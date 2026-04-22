import { Telegraf, Markup } from "telegraf";
import cron from "node-cron";
import dayjs from "dayjs";
import utc from "dayjs/plugin/utc.js";
import timezone from "dayjs/plugin/timezone.js";
import { db } from "@workspace/db";
import { usersTable, attendanceTable, settingsTable, holidaysTable } from "@workspace/db";
import { eq, and, sql } from "drizzle-orm";
import { logger } from "../lib/logger.js";

dayjs.extend(utc);
dayjs.extend(timezone);

const TZ            = "Asia/Tashkent";
const ADMIN_ID      = Number(process.env.ADMIN_TELEGRAM_ID || "7137199115");
const GROUP_CHAT_ID = process.env.GROUP_CHAT_ID || "-1003593949523";
const WORK_START    = 8;
const WORK_END      = 18;
const CHECKIN_FROM  = 6;
const CHECKIN_TO    = 13;
const CHECKOUT_FROM = 12;

const nowTZ    = () => dayjs().tz(TZ);
const todayStr = () => nowTZ().format("YYYY-MM-DD");

const pendingLocation = new Map<number, "checkin">();

const mainKeyboard = Markup.keyboard([
  ["✅ Keldim", "❌ Ketdim"],
  ["📊 Statistikam", "📅 Haftalik"],
]).resize();

const adminKeyboard = Markup.inlineKeyboard([
  [Markup.button.callback("👥 Xodimlar", "adm_users"), Markup.button.callback("📋 Bugungi", "adm_today")],
  [Markup.button.callback("📊 Oylik", "adm_report"), Markup.button.callback("📆 Yillik", "adm_year")],
  [Markup.button.callback("📤 Eksport CSV", "adm_export"), Markup.button.callback("🎉 Bayramlar", "adm_holidays")],
  [Markup.button.callback("🌍 Geo sozlama", "adm_geo"), Markup.button.callback("📢 Xabar yuborish", "adm_broadcast")],
]);

// ─── Haversine (km) ──────────────────────────────────────────────────────────
function haversine(lat1: number, lon1: number, lat2: number, lon2: number) {
  const R  = 6371000;
  const dL = ((lat2 - lat1) * Math.PI) / 180;
  const dl = ((lon2 - lon1) * Math.PI) / 180;
  const a  =
    Math.sin(dL / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) *
    Math.cos((lat2 * Math.PI) / 180) *
    Math.sin(dl / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// ─── DB yordamchi ─────────────────────────────────────────────────────────────
async function getUser(telegramId: number) {
  const [u] = await db.select().from(usersTable)
    .where(and(eq(usersTable.telegramId, telegramId), eq(usersTable.isActive, true)));
  return u ?? null;
}

async function getTodayRecord(telegramId: number) {
  const [r] = await db.select().from(attendanceTable)
    .where(and(eq(attendanceTable.telegramId, telegramId), eq(attendanceTable.date, todayStr())));
  return r ?? null;
}

async function getSetting(key: string): Promise<string | null> {
  const [r] = await db.select().from(settingsTable).where(eq(settingsTable.key, key));
  return r?.value ?? null;
}

async function setSetting(key: string, value: string) {
  await db.insert(settingsTable).values({ key, value })
    .onConflictDoUpdate({ target: settingsTable.key, set: { value } });
}

async function isHoliday(dateStr: string): Promise<boolean> {
  const [r] = await db.select().from(holidaysTable).where(eq(holidaysTable.date, dateStr));
  return !!r;
}

async function isGeoRequired(): Promise<boolean> {
  const v = await getSetting("geo_required");
  return v === "true";
}

async function getOfficeLoc(): Promise<{ lat: number; lon: number; radius: number } | null> {
  const [lat, lon, rad] = await Promise.all([
    getSetting("office_lat"),
    getSetting("office_lon"),
    getSetting("office_radius"),
  ]);
  if (!lat || !lon) return null;
  return { lat: Number(lat), lon: Number(lon), radius: Number(rad || "300") };
}

// ─── DB jadvallarni yaratish ──────────────────────────────────────────────────
async function migrate() {
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS bot_users (
      telegram_id BIGINT PRIMARY KEY,
      name TEXT NOT NULL,
      is_active BOOLEAN NOT NULL DEFAULT true,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS attendance (
      id SERIAL PRIMARY KEY,
      telegram_id BIGINT NOT NULL REFERENCES bot_users(telegram_id),
      date DATE NOT NULL,
      arrived_at TIMESTAMPTZ,
      left_at TIMESTAMPTZ,
      total_hours NUMERIC(5,2),
      late_minutes INT DEFAULT 0,
      UNIQUE(telegram_id, date)
    )
  `);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS bot_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )
  `);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS holidays (
      date DATE PRIMARY KEY,
      name TEXT NOT NULL
    )
  `);
  await db.execute(sql`
    ALTER TABLE attendance ADD COLUMN IF NOT EXISTS late_minutes INT DEFAULT 0
  `);
  await db.insert(usersTable)
    .values({ telegramId: ADMIN_ID, name: "Admin", isActive: true })
    .onConflictDoNothing();
}

// ─── CSV generator ────────────────────────────────────────────────────────────
function toCSV(rows: Record<string, string | number | null>[]): Buffer {
  if (!rows.length) return Buffer.from("Ma'lumot yo'q");
  const headers = Object.keys(rows[0]!);
  const lines   = [
    headers.join(","),
    ...rows.map(r =>
      headers.map(h => {
        const v = r[h] ?? "";
        return String(v).includes(",") ? `"${v}"` : String(v);
      }).join(","),
    ),
  ];
  return Buffer.from("\uFEFF" + lines.join("\n"), "utf8");
}

// ─── Bot ──────────────────────────────────────────────────────────────────────
export async function startBot() {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) { logger.error("TELEGRAM_BOT_TOKEN topilmadi"); return; }

  await migrate();
  logger.info({ ADMIN_ID, GROUP_CHAT_ID }, "Bot ishga tushmoqda");

  const bot = new Telegraf(token);

  async function toGroup(text: string) {
    try { await bot.telegram.sendMessage(GROUP_CHAT_ID, text); }
    catch (e) { logger.warn({ e }, "Guruhga xabar yuborilmadi"); }
  }

  const isAdmin = (id: number) => id === ADMIN_ID;

  // ── /start ─────────────────────────────────────────────────────────────────
  bot.start(async (ctx) => {
    if (ctx.chat.type !== "private") return;
    const tid  = ctx.from.id;
    const user = await getUser(tid);
    if (!user) {
      return ctx.reply(
        `⛔ Siz ro'yxatda yo'qsiz.\n\nAdminga quyidagi ID raqamingizni yuboring:\n<code>${tid}</code>`,
        { parse_mode: "HTML" },
      );
    }
    const adminHelp = isAdmin(tid)
      ? "\n\n🔐 <b>Admin menyusi uchun:</b> /admin"
      : "";
    return ctx.reply(
      `👋 Salom, <b>${user.name}</b>!\n🕗 Ish vaqti: ${WORK_START}:00 – ${WORK_END}:00${adminHelp}`,
      { parse_mode: "HTML", reply_markup: mainKeyboard.reply_markup },
    );
  });

  // ── /myid ──────────────────────────────────────────────────────────────────
  bot.command("myid", async (ctx) => {
    const tid  = ctx.from.id;
    const full = [ctx.from.first_name, ctx.from.last_name].filter(Boolean).join(" ");
    return ctx.reply(
      `🆔 Sizning Telegram ID:\n\n<code>${tid}</code>\n👤 Ism: ${full}`,
      { parse_mode: "HTML" },
    );
  });

  // ── /admin ─────────────────────────────────────────────────────────────────
  bot.command("admin", async (ctx) => {
    if (!isAdmin(ctx.from.id)) return ctx.reply("❌ Bu buyruq faqat admin uchun.");
    return ctx.reply("🔐 <b>Admin paneli</b>", { parse_mode: "HTML", reply_markup: adminKeyboard.reply_markup });
  });

  // ── Admin inline callbacks ─────────────────────────────────────────────────
  bot.action("adm_users",     async (ctx) => { await ctx.answerCbQuery(); await sendUsers(ctx as any); });
  bot.action("adm_today",     async (ctx) => { await ctx.answerCbQuery(); await sendToday(ctx as any); });
  bot.action("adm_report",    async (ctx) => { await ctx.answerCbQuery(); await sendReport(ctx as any, nowTZ().format("YYYY-MM")); });
  bot.action("adm_year",      async (ctx) => { await ctx.answerCbQuery(); await sendYearReport(ctx as any); });
  bot.action("adm_export",    async (ctx) => { await ctx.answerCbQuery(); await sendExport(ctx as any, nowTZ().format("YYYY-MM")); });
  bot.action("adm_holidays",  async (ctx) => { await ctx.answerCbQuery(); await sendHolidays(ctx as any); });
  bot.action("adm_geo",       async (ctx) => { await ctx.answerCbQuery(); await sendGeoInfo(ctx as any); });
  bot.action("adm_broadcast", async (ctx) => {
    await ctx.answerCbQuery();
    return ctx.reply("📢 Xabar matnini yozing:\n\n/broadcast <xabar matni>");
  });

  // ── ✅ Keldim ──────────────────────────────────────────────────────────────
  bot.hears("✅ Keldim", async (ctx) => {
    if (ctx.chat.type !== "private") return;
    const tid  = ctx.from.id;
    const user = await getUser(tid);
    if (!user) return ctx.reply(`⛔ Ro'yxatda yo'qsiz. ID: <code>${tid}</code>`, { parse_mode: "HTML" });

    const h = nowTZ().hour();
    if (h < CHECKIN_FROM || h >= CHECKIN_TO) {
      return ctx.reply(`⏰ Keldim faqat ${CHECKIN_FROM}:00–${CHECKIN_TO}:00 orasida.`, mainKeyboard);
    }

    const rec = await getTodayRecord(tid);
    if (rec?.arrivedAt) {
      return ctx.reply(
        `⚠️ Bugun allaqachon belgilagan. 🕐 ${dayjs(rec.arrivedAt).tz(TZ).format("HH:mm")}`,
        mainKeyboard,
      );
    }

    if (await isHoliday(todayStr())) {
      return ctx.reply("🎉 Bugun bayram kuni! Hordiq oling.", mainKeyboard);
    }

    const geoReq = await isGeoRequired();
    if (geoReq) {
      const office = await getOfficeLoc();
      if (office) {
        pendingLocation.set(tid, "checkin");
        return ctx.reply(
          "📍 Kelganingizni tasdiqlash uchun joylashuvingizni yuboring:",
          Markup.keyboard([
            [Markup.button.locationRequest("📍 Joylashuvni yuborish")],
            ["❌ Bekor qilish"],
          ]).resize(),
        );
      }
    }

    await doCheckin(ctx as any, tid, user.name);
  });

  // ── Location handler ───────────────────────────────────────────────────────
  bot.on("location", async (ctx) => {
    if (ctx.chat.type !== "private") return;
    const tid    = ctx.from.id;
    const action = pendingLocation.get(tid);
    if (!action) return;

    pendingLocation.delete(tid);
    const { latitude, longitude } = ctx.message.location;
    const office = await getOfficeLoc();

    if (!office) {
      await doCheckin(ctx as any, tid, (await getUser(tid))?.name ?? "Noma'lum");
      return;
    }

    const dist = haversine(latitude, longitude, office.lat, office.lon);
    if (dist > office.radius) {
      return ctx.reply(
        `🚫 Siz ofisdan tashqaridasiz.\n📏 Masofa: ${Math.round(dist)} m (ruxsat: ${office.radius} m)\n\nFaqat ofisdan Keldim bosishingiz mumkin.`,
        mainKeyboard,
      );
    }

    const user = await getUser(tid);
    if (!user) return;
    await doCheckin(ctx as any, tid, user.name);
  });

  async function doCheckin(ctx: any, tid: number, name: string) {
    const now     = nowTZ().toDate();
    const today   = todayStr();
    const arrTime = nowTZ();
    const lateMin = Math.max(
      0,
      arrTime.diff(nowTZ().startOf("day").add(WORK_START, "hour"), "minute"),
    );

    const rec = await getTodayRecord(tid);
    if (rec) {
      await db.update(attendanceTable)
        .set({ arrivedAt: now, lateMinutes: lateMin } as any)
        .where(eq(attendanceTable.id, rec.id));
    } else {
      await db.insert(attendanceTable)
        .values({ telegramId: tid, date: today, arrivedAt: now, lateMinutes: lateMin } as any);
    }

    const timeStr = arrTime.format("HH:mm");
    const dateStr = arrTime.format("DD.MM.YYYY");
    const late    = lateMin > 0;
    const lateStr = late ? `\n⚠️ Kechikish: ${lateMin} daqiqa` : "";

    await ctx.reply(
      `✅ Qayd etildi!\n\n👤 ${name}\n📅 ${dateStr}\n🕐 Kelgan: <b>${timeStr}</b>${lateStr}`,
      { parse_mode: "HTML", reply_markup: mainKeyboard.reply_markup },
    );
    await toGroup(late
      ? `🟡 ${name} kech keldi — ${timeStr} (${lateMin} min) | ${dateStr}`
      : `✅ ${name} keldi — ${timeStr} | ${dateStr}`,
    );
  }

  // ── ❌ Ketdim ──────────────────────────────────────────────────────────────
  bot.hears("❌ Ketdim", async (ctx) => {
    if (ctx.chat.type !== "private") return;
    const tid  = ctx.from.id;
    const user = await getUser(tid);
    if (!user) return ctx.reply(`⛔ Ro'yxatda yo'qsiz. ID: <code>${tid}</code>`, { parse_mode: "HTML" });

    const h = nowTZ().hour();
    if (h < CHECKOUT_FROM) return ctx.reply(`⏰ Ketdim faqat ${CHECKOUT_FROM}:00 dan keyin.`, mainKeyboard);

    const rec = await getTodayRecord(tid);
    if (!rec?.arrivedAt) return ctx.reply("⚠️ Avval '✅ Keldim' bosing!", mainKeyboard);
    if (rec.leftAt) {
      return ctx.reply(
        `⚠️ Ketganingiz allaqachon belgilangan.\n🕕 Ketgan: ${dayjs(rec.leftAt).tz(TZ).format("HH:mm")}`,
        mainKeyboard,
      );
    }

    const arrived = dayjs(rec.arrivedAt).tz(TZ);
    const now     = nowTZ();
    const mins    = now.diff(arrived, "minute");
    if (mins < 1) return ctx.reply("⚠️ Kelganingizdan keyin kamida 1 daqiqa o'tishi kerak!", mainKeyboard);

    const totalHours = mins / 60;
    await db.update(attendanceTable)
      .set({ leftAt: now.toDate(), totalHours: totalHours.toFixed(2) })
      .where(eq(attendanceTable.id, rec.id));

    const arrStr  = arrived.format("HH:mm");
    const leftStr = now.format("HH:mm");
    const dateStr = now.format("DD.MM.YYYY");
    const hh      = Math.floor(totalHours);
    const mm      = Math.round((totalHours - hh) * 60);
    const early   = totalHours < (WORK_END - WORK_START);
    const earlyNote = early ? "\n⚠️ Ish vaqti tugamay ketdingiz!" : "";

    await ctx.reply(
      `✅ Ketish qayd etildi!\n\n👤 ${user.name}\n📅 ${dateStr}\n🕐 ${arrStr} → 🕕 ${leftStr}\n⏱ Ishlagan: <b>${hh} soat ${mm} min</b>${earlyNote}`,
      { parse_mode: "HTML", reply_markup: mainKeyboard.reply_markup },
    );
    await toGroup(`❌ ${user.name} ketdi — ${leftStr} | ⏱ ${hh}h ${mm}min | ${dateStr}`);
  });

  // ── 📊 Statistikam ─────────────────────────────────────────────────────────
  bot.hears("📊 Statistikam", async (ctx) => {
    if (ctx.chat.type !== "private") return;
    const tid  = ctx.from.id;
    const user = await getUser(tid);
    if (!user) return;

    const now = nowTZ();
    const ms  = now.startOf("month").format("YYYY-MM-DD");
    const me  = now.endOf("month").format("YYYY-MM-DD");

    const rows = await db.execute(sql`
      SELECT
        COUNT(*) FILTER (WHERE arrived_at IS NOT NULL)::int  AS days_came,
        ROUND(COALESCE(SUM(total_hours::numeric), 0), 1)     AS total_hours,
        COALESCE(SUM(late_minutes), 0)::int                  AS total_late_min,
        COUNT(*) FILTER (WHERE late_minutes > 0)::int        AS late_days,
        COUNT(DISTINCT d.d)::int                             AS work_days
      FROM attendance a
      RIGHT JOIN (
        SELECT generate_series(${ms}::date, ${me}::date, '1 day'::interval)::date AS d
      ) d ON a.date = d.d AND a.telegram_id = ${tid}
      WHERE EXTRACT(DOW FROM d.d) NOT IN (0,6)
    `);
    const r = rows.rows[0] as {
      days_came: number; total_hours: string;
      total_late_min: number; late_days: number; work_days: number;
    };
    const pct = r.work_days ? Math.round((r.days_came / r.work_days) * 100) : 0;
    const lh  = Math.floor((r.total_late_min || 0) / 60);
    const lm  = (r.total_late_min || 0) % 60;

    return ctx.reply(
      `📊 <b>${now.format("MMMM YYYY")} statistikasi</b>\n\n` +
      `👤 ${user.name}\n` +
      `📅 Kelgan: <b>${r.days_came}/${r.work_days}</b> kun (<b>${pct}%</b>)\n` +
      `⏱ Jami: <b>${r.total_hours} soat</b>\n` +
      `⚠️ Kech kelgan: <b>${r.late_days}</b> kun\n` +
      (r.total_late_min > 0 ? `🕐 Jami kechikish: <b>${lh ? lh + " soat " : ""}${lm} min</b>` : "✅ Hech qachon kechmagan!"),
      { parse_mode: "HTML" },
    );
  });

  // ── 📅 Haftalik ────────────────────────────────────────────────────────────
  bot.hears("📅 Haftalik", async (ctx) => {
    if (ctx.chat.type !== "private") return;
    const tid  = ctx.from.id;
    const user = await getUser(tid);
    if (!user) return;

    const now   = nowTZ();
    const start = now.startOf("week").add(1, "day");
    const end   = now.endOf("week").add(1, "day");

    const rows = await db.execute(sql`
      SELECT date, arrived_at, left_at, total_hours, late_minutes
      FROM attendance
      WHERE telegram_id = ${tid} AND date >= ${start.format("YYYY-MM-DD")} AND date <= ${end.format("YYYY-MM-DD")}
      ORDER BY date
    `);
    const recs = rows.rows as {
      date: string; arrived_at: string | null;
      left_at: string | null; total_hours: string | null; late_minutes: number | null;
    }[];

    const days = ["Du", "Se", "Ch", "Pa", "Ju", "Sha", "Yak"];
    let lines = "";
    for (let i = 0; i < 5; i++) {
      const d   = start.add(i, "day");
      const ds  = d.format("YYYY-MM-DD");
      const rec = recs.find(r => r.date === ds);
      const day = days[i];
      const dStr = d.format("DD.MM");
      if (!rec?.arrived_at) {
        lines += `${day} ${dStr}: ❌\n`;
      } else {
        const arr  = dayjs(rec.arrived_at).tz(TZ).format("HH:mm");
        const left = rec.left_at ? dayjs(rec.left_at).tz(TZ).format("HH:mm") : "🟢";
        const late = rec.late_minutes && rec.late_minutes > 0 ? ` ⚠️${rec.late_minutes}min` : "";
        lines += `${day} ${dStr}: ${arr}→${left}${late}\n`;
      }
    }

    return ctx.reply(
      `📅 <b>Haftalik — ${start.format("DD.MM")} – ${end.format("DD.MM.YYYY")}</b>\n\n${lines}`,
      { parse_mode: "HTML" },
    );
  });

  // ── Bekor qilish (geo) ─────────────────────────────────────────────────────
  bot.hears("❌ Bekor qilish", async (ctx) => {
    if (ctx.chat.type !== "private") return;
    pendingLocation.delete(ctx.from.id);
    return ctx.reply("Bekor qilindi.", mainKeyboard);
  });

  // ─────────────────── ADMIN BUYRUQLARI ─────────────────────────────────────

  // ── /adduser ───────────────────────────────────────────────────────────────
  bot.command("adduser", async (ctx) => {
    if (!isAdmin(ctx.from.id)) return ctx.reply("❌ Bu buyruq faqat admin uchun.");
    const parts = ctx.message.text.trim().split(/\s+/).slice(1);
    if (parts.length < 2)
      return ctx.reply("❌ Format:\n/adduser <telegram_id> <ism>\n\nMisol:\n/adduser 123456789 Ali Valiyev");

    const tid  = Number(parts[0]);
    const name = parts.slice(1).join(" ");
    if (!tid || isNaN(tid)) return ctx.reply("❌ Telegram ID noto'g'ri.");

    await db.insert(usersTable).values({ telegramId: tid, name, isActive: true })
      .onConflictDoUpdate({ target: usersTable.telegramId, set: { name, isActive: true } });

    await ctx.reply(`✅ Xodim qo'shildi!\n👤 ${name}\n🆔 ${tid}`);
    try {
      await bot.telegram.sendMessage(
        tid,
        `✅ Siz ishchilar ro'yxatiga qo'shildingiz!\n\nSalom, <b>${name}</b>!\nBotdan foydalanish uchun /start bosing.`,
        { parse_mode: "HTML" },
      );
    } catch {
      await ctx.reply("ℹ️ Xodimga xabar yuborilmadi — u avval /start bosishi kerak.");
    }
  });

  // ── /edituser ──────────────────────────────────────────────────────────────
  bot.command("edituser", async (ctx) => {
    if (!isAdmin(ctx.from.id)) return ctx.reply("❌ Bu buyruq faqat admin uchun.");
    const parts = ctx.message.text.trim().split(/\s+/).slice(1);
    if (parts.length < 2)
      return ctx.reply("❌ Format:\n/edituser <telegram_id> <yangi ism>");

    const tid  = Number(parts[0]);
    const name = parts.slice(1).join(" ");
    if (!tid || isNaN(tid)) return ctx.reply("❌ Telegram ID noto'g'ri.");

    const [user] = await db.select().from(usersTable).where(eq(usersTable.telegramId, tid));
    if (!user) return ctx.reply("❌ Bu ID li xodim topilmadi.");

    await db.update(usersTable).set({ name }).where(eq(usersTable.telegramId, tid));
    return ctx.reply(`✅ Yangilandi!\n👤 ${user.name} → ${name}`);
  });

  // ── /removeuser ────────────────────────────────────────────────────────────
  bot.command("removeuser", async (ctx) => {
    if (!isAdmin(ctx.from.id)) return ctx.reply("❌ Bu buyruq faqat admin uchun.");
    const parts = ctx.message.text.trim().split(/\s+/).slice(1);
    if (!parts[0]) return ctx.reply("❌ Format:\n/removeuser <telegram_id>");

    const tid = Number(parts[0]);
    if (!tid || isNaN(tid)) return ctx.reply("❌ Telegram ID noto'g'ri.");

    const [user] = await db.select().from(usersTable).where(eq(usersTable.telegramId, tid));
    if (!user) return ctx.reply("❌ Bu ID li xodim topilmadi.");

    await db.update(usersTable).set({ isActive: false }).where(eq(usersTable.telegramId, tid));
    return ctx.reply(`✅ ${user.name} o'chirildi.`);
  });

  // ── /users helper ──────────────────────────────────────────────────────────
  async function sendUsers(ctx: any) {
    const users = await db.select().from(usersTable).where(eq(usersTable.isActive, true));
    if (!users.length) return ctx.reply("📋 Ro'yxat bo'sh.\n\n/adduser <id> <ism>");
    const list = users.map((u, i) => `${i + 1}. <b>${u.name}</b>\n   🆔 <code>${u.telegramId}</code>`).join("\n\n");
    return ctx.reply(`👥 <b>Xodimlar (${users.length} nafar):</b>\n\n${list}`, { parse_mode: "HTML" });
  }
  bot.command("users", async (ctx) => {
    if (!isAdmin(ctx.from.id)) return ctx.reply("❌ Bu buyruq faqat admin uchun.");
    return sendUsers(ctx);
  });

  // ── /today helper ──────────────────────────────────────────────────────────
  async function sendToday(ctx: any) {
    const today   = todayStr();
    const dateStr = nowTZ().format("DD.MM.YYYY");
    const rows    = await db.execute(sql`
      SELECT u.name, a.arrived_at, a.left_at, a.total_hours, a.late_minutes
      FROM bot_users u
      LEFT JOIN attendance a ON a.telegram_id = u.telegram_id AND a.date = ${today}
      WHERE u.is_active = true
      ORDER BY a.arrived_at ASC NULLS LAST, u.name
    `);
    const all = rows.rows as {
      name: string; arrived_at: string | null;
      left_at: string | null; total_hours: string | null; late_minutes: number | null;
    }[];

    const came    = all.filter(r => r.arrived_at);
    const notCame = all.filter(r => !r.arrived_at);

    const cameLines = came.map(r => {
      const arr  = dayjs(r.arrived_at!).tz(TZ).format("HH:mm");
      const left = r.left_at ? dayjs(r.left_at).tz(TZ).format("HH:mm") : "🟢 ishda";
      const h    = r.total_hours ? `(${Number(r.total_hours).toFixed(1)}h)` : "";
      const late = r.late_minutes && r.late_minutes > 0 ? ` ⚠️+${r.late_minutes}min` : "";
      return `✅ ${r.name} — ${arr}→${left} ${h}${late}`;
    }).join("\n");
    const notCameLines = notCame.map(r => `❌ ${r.name}`).join("\n");

    let text = `📋 <b>Bugungi davomat — ${dateStr}</b>\n\n`;
    if (cameLines)    text += `<b>Kelganlar (${came.length}):</b>\n${cameLines}\n\n`;
    if (notCameLines) text += `<b>Kelmaganlar (${notCame.length}):</b>\n${notCameLines}`;
    if (!cameLines && !notCameLines) text += "Hozircha ma'lumot yo'q.";
    return ctx.reply(text, { parse_mode: "HTML" });
  }
  bot.command("today", async (ctx) => {
    if (!isAdmin(ctx.from.id)) return ctx.reply("❌ Bu buyruq faqat admin uchun.");
    return sendToday(ctx);
  });

  // ── /report helper ─────────────────────────────────────────────────────────
  async function sendReport(ctx: any, monthStr: string) {
    const mDay = dayjs.tz(`${monthStr}-01`, TZ);
    const ms   = mDay.startOf("month").format("YYYY-MM-DD");
    const me   = mDay.endOf("month").format("YYYY-MM-DD");

    const workDaysQ = await db.execute(sql`
      SELECT COUNT(*)::int AS cnt FROM generate_series(${ms}::date, ${me}::date, '1 day') d
      WHERE EXTRACT(DOW FROM d) NOT IN (0,6)
        AND d::date NOT IN (SELECT date FROM holidays WHERE date >= ${ms} AND date <= ${me})
    `);
    const workDays = (workDaysQ.rows[0] as { cnt: number }).cnt;

    const rows = await db.execute(sql`
      SELECT
        u.name,
        COUNT(a.id) FILTER (WHERE a.arrived_at IS NOT NULL)::int AS days_came,
        ROUND(COALESCE(SUM(a.total_hours::numeric), 0), 1)       AS total_hours,
        COUNT(a.id) FILTER (WHERE a.late_minutes > 0)::int       AS late_days,
        COALESCE(SUM(a.late_minutes), 0)::int                    AS total_late_min
      FROM bot_users u
      LEFT JOIN attendance a ON a.telegram_id = u.telegram_id AND a.date >= ${ms} AND a.date <= ${me}
      WHERE u.is_active = true
      GROUP BY u.telegram_id, u.name
      ORDER BY days_came DESC, u.name
    `);
    const results = rows.rows as {
      name: string; days_came: number; total_hours: string;
      late_days: number; total_late_min: number;
    }[];
    if (!results.length) return ctx.reply("📊 Hozircha ma'lumot yo'q.");

    const lines = results.map((r, i) => {
      const pct   = workDays ? Math.round((r.days_came / workDays) * 100) : 0;
      const lateStr = r.late_days > 0 ? ` | ⚠️${r.late_days} marta (${r.total_late_min}min)` : "";
      return `${i + 1}. <b>${r.name}</b>\n   📅 ${r.days_came}/${workDays} kun (${pct}%) | ⏱ ${r.total_hours}h${lateStr}`;
    });

    return ctx.reply(
      `📊 <b>Oylik hisobot — ${mDay.format("MMMM YYYY")}</b>\n📅 Ish kunlari: ${workDays}\n\n${lines.join("\n\n")}`,
      { parse_mode: "HTML" },
    );
  }
  bot.command("report", async (ctx) => {
    if (!isAdmin(ctx.from.id)) return ctx.reply("❌ Bu buyruq faqat admin uchun.");
    const parts  = ctx.message.text.trim().split(/\s+/);
    const month  = parts[1] ?? nowTZ().format("YYYY-MM");
    return sendReport(ctx, month);
  });

  // ── /yearreport helper ─────────────────────────────────────────────────────
  async function sendYearReport(ctx: any) {
    const year = nowTZ().year();
    const ys   = `${year}-01-01`;
    const ye   = `${year}-12-31`;

    const rows = await db.execute(sql`
      SELECT
        u.name,
        COUNT(a.id) FILTER (WHERE a.arrived_at IS NOT NULL)::int AS days_came,
        ROUND(COALESCE(SUM(a.total_hours::numeric), 0), 0)       AS total_hours,
        COUNT(a.id) FILTER (WHERE a.late_minutes > 0)::int       AS late_days
      FROM bot_users u
      LEFT JOIN attendance a ON a.telegram_id = u.telegram_id AND a.date >= ${ys} AND a.date <= ${ye}
      WHERE u.is_active = true
      GROUP BY u.telegram_id, u.name
      ORDER BY days_came DESC, u.name
    `);
    const results = rows.rows as { name: string; days_came: number; total_hours: string; late_days: number }[];
    if (!results.length) return ctx.reply("📊 Hozircha ma'lumot yo'q.");

    const lines = results.map((r, i) => {
      const lateStr = r.late_days > 0 ? ` | ⚠️${r.late_days} kun kech` : " | ✅";
      return `${i + 1}. <b>${r.name}</b> — ${r.days_came} kun | ${r.total_hours}h${lateStr}`;
    });
    return ctx.reply(
      `📆 <b>Yillik hisobot — ${year}</b>\n\n${lines.join("\n")}`,
      { parse_mode: "HTML" },
    );
  }
  bot.command("yearreport", async (ctx) => {
    if (!isAdmin(ctx.from.id)) return ctx.reply("❌ Bu buyruq faqat admin uchun.");
    return sendYearReport(ctx);
  });

  // ── /export helper ─────────────────────────────────────────────────────────
  async function sendExport(ctx: any, monthStr: string) {
    const mDay = dayjs.tz(`${monthStr}-01`, TZ);
    const ms   = mDay.startOf("month").format("YYYY-MM-DD");
    const me   = mDay.endOf("month").format("YYYY-MM-DD");

    const rows = await db.execute(sql`
      SELECT
        u.name AS "Ism",
        a.date AS "Sana",
        TO_CHAR(a.arrived_at AT TIME ZONE 'Asia/Tashkent', 'HH24:MI') AS "Kelgan",
        TO_CHAR(a.left_at   AT TIME ZONE 'Asia/Tashkent', 'HH24:MI') AS "Ketgan",
        ROUND(a.total_hours::numeric, 2) AS "Soat",
        a.late_minutes AS "Kechikish (min)"
      FROM bot_users u
      LEFT JOIN attendance a ON a.telegram_id = u.telegram_id AND a.date >= ${ms} AND a.date <= ${me}
      WHERE u.is_active = true
      ORDER BY a.date, u.name
    `);

    const csv  = toCSV(rows.rows as any);
    const name = `davomat_${monthStr}.csv`;

    await ctx.replyWithDocument({ source: csv, filename: name },
      { caption: `📤 ${mDay.format("MMMM YYYY")} — davomat hisoboti` });
  }
  bot.command("export", async (ctx) => {
    if (!isAdmin(ctx.from.id)) return ctx.reply("❌ Bu buyruq faqat admin uchun.");
    const parts = ctx.message.text.trim().split(/\s+/);
    const month = parts[1] ?? nowTZ().format("YYYY-MM");
    return sendExport(ctx, month);
  });

  // ── /addholiday ────────────────────────────────────────────────────────────
  bot.command("addholiday", async (ctx) => {
    if (!isAdmin(ctx.from.id)) return ctx.reply("❌ Bu buyruq faqat admin uchun.");
    const parts = ctx.message.text.trim().split(/\s+/).slice(1);
    if (parts.length < 2) return ctx.reply("❌ Format:\n/addholiday YYYY-MM-DD nom");

    const date = parts[0]!;
    const name = parts.slice(1).join(" ");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return ctx.reply("❌ Sana formati: YYYY-MM-DD");

    await db.insert(holidaysTable).values({ date, name })
      .onConflictDoUpdate({ target: holidaysTable.date, set: { name } });

    return ctx.reply(`🎉 Bayram qo'shildi!\n📅 ${dayjs(date).format("DD.MM.YYYY")} — ${name}`);
  });

  // ── /removeholiday ─────────────────────────────────────────────────────────
  bot.command("removeholiday", async (ctx) => {
    if (!isAdmin(ctx.from.id)) return ctx.reply("❌ Bu buyruq faqat admin uchun.");
    const parts = ctx.message.text.trim().split(/\s+/).slice(1);
    if (!parts[0]) return ctx.reply("❌ Format:\n/removeholiday YYYY-MM-DD");

    const date = parts[0];
    await db.delete(holidaysTable).where(eq(holidaysTable.date, date));
    return ctx.reply(`✅ O'chirildi: ${date}`);
  });

  // ── /holidays helper ───────────────────────────────────────────────────────
  async function sendHolidays(ctx: any) {
    const now = nowTZ();
    const ys  = now.startOf("year").format("YYYY-MM-DD");
    const ye  = now.endOf("year").format("YYYY-MM-DD");
    const hols = await db.select().from(holidaysTable)
      .where(and(sql`date >= ${ys}`, sql`date <= ${ye}`));

    if (!hols.length)
      return ctx.reply("📅 Bu yil uchun bayramlar kiritilmagan.\n\n/addholiday YYYY-MM-DD nom");

    const list = hols
      .sort((a, b) => a.date.localeCompare(b.date))
      .map(h => `🎉 ${dayjs(h.date).format("DD.MM.YYYY")} — ${h.name}`)
      .join("\n");
    return ctx.reply(`🎉 <b>${now.year()} yil bayramlari:</b>\n\n${list}`, { parse_mode: "HTML" });
  }
  bot.command("holidays", async (ctx) => {
    if (!isAdmin(ctx.from.id)) return ctx.reply("❌ Bu buyruq faqat admin uchun.");
    return sendHolidays(ctx);
  });

  // ── /setoffice ─────────────────────────────────────────────────────────────
  bot.command("setoffice", async (ctx) => {
    if (!isAdmin(ctx.from.id)) return ctx.reply("❌ Bu buyruq faqat admin uchun.");

    const parts = ctx.message.text.trim().split(/\s+/).slice(1);
    if (parts.length < 2)
      return ctx.reply(
        "❌ Format:\n/setoffice <kenglik> <uzunlik> [radius_metr]\n\nMisol:\n/setoffice 41.2995 69.2401 300\n\n" +
        "💡 Google Maps'dan koordinata olish:\n" +
        "Ofis ustiga bosing → o'ng tugma → koordinatalarni nusxalang",
      );

    const lat    = Number(parts[0]);
    const lon    = Number(parts[1]);
    const radius = parts[2] ? Number(parts[2]) : 300;

    if (isNaN(lat) || isNaN(lon)) return ctx.reply("❌ Koordinatalar noto'g'ri.");

    await setSetting("office_lat", String(lat));
    await setSetting("office_lon", String(lon));
    await setSetting("office_radius", String(radius));

    return ctx.reply(
      `✅ Ofis joylashuvi saqlandi!\n\n🌍 Kenglik: ${lat}\n🌍 Uzunlik: ${lon}\n📏 Radius: ${radius} metr`,
    );
  });

  // ── /geocheck ──────────────────────────────────────────────────────────────
  bot.command("geocheck", async (ctx) => {
    if (!isAdmin(ctx.from.id)) return ctx.reply("❌ Bu buyruq faqat admin uchun.");
    const parts = ctx.message.text.trim().split(/\s+/).slice(1);
    const arg   = parts[0]?.toLowerCase();

    if (arg === "on") {
      const office = await getOfficeLoc();
      if (!office) return ctx.reply("❌ Avval ofis manzilini kiriting:\n/setoffice <lat> <lon> [radius]");
      await setSetting("geo_required", "true");
      return ctx.reply("✅ Geolokatsiya tekshiruvi yoqildi!\n\nEndi xodimlar Keldim bosayotganda joylashuvini yuborishlari kerak.");
    }
    if (arg === "off") {
      await setSetting("geo_required", "false");
      return ctx.reply("✅ Geolokatsiya tekshiruvi o'chirildi.");
    }

    const current = await isGeoRequired();
    const office  = await getOfficeLoc();
    return ctx.reply(
      `🌍 <b>Geo holati:</b> ${current ? "✅ Yoqiq" : "❌ O'chiq"}\n` +
      (office ? `📍 Ofis: ${office.lat}, ${office.lon} (${office.radius}m)\n` : "📍 Ofis: belgilanmagan\n") +
      "\n/geocheck on — yoqish\n/geocheck off — o'chirish",
      { parse_mode: "HTML" },
    );
  });

  // ── /geo info helper ───────────────────────────────────────────────────────
  async function sendGeoInfo(ctx: any) {
    const current = await isGeoRequired();
    const office  = await getOfficeLoc();
    return ctx.reply(
      `🌍 <b>Geo sozlamalar:</b>\n\n` +
      `Holat: ${current ? "✅ Yoqiq" : "❌ O'chiq"}\n` +
      (office ? `📍 Ofis: ${office.lat}, ${office.lon}\n📏 Radius: ${office.radius}m\n` : "📍 Ofis belgilanmagan\n") +
      "\nBuyruqlar:\n" +
      "/setoffice <lat> <lon> [radius] — ofis qo'yish\n" +
      "/geocheck on — yoqish\n" +
      "/geocheck off — o'chirish",
      { parse_mode: "HTML" },
    );
  }

  // ── /broadcast ─────────────────────────────────────────────────────────────
  bot.command("broadcast", async (ctx) => {
    if (!isAdmin(ctx.from.id)) return ctx.reply("❌ Bu buyruq faqat admin uchun.");
    const text = ctx.message.text.trim().split(/\s+/).slice(1).join(" ");
    if (!text) return ctx.reply("❌ Format:\n/broadcast <xabar matni>");

    const users  = await db.select().from(usersTable).where(eq(usersTable.isActive, true));
    let sent = 0, failed = 0;
    for (const u of users) {
      if (u.telegramId === ADMIN_ID) continue;
      try {
        await bot.telegram.sendMessage(u.telegramId, `📢 <b>Admin xabari:</b>\n\n${text}`, { parse_mode: "HTML" });
        sent++;
      } catch { failed++; }
    }
    return ctx.reply(`✅ Yuborildi!\n✔️ ${sent} ta muvaffaqiyatli\n❌ ${failed} ta xato`);
  });

  // ── Boshqa xabarlar ────────────────────────────────────────────────────────
  bot.on("message", async (ctx) => {
    if (!("text" in ctx.message) || ctx.chat.type !== "private") return;
    const tid  = ctx.from.id;
    const user = await getUser(tid);
    if (!user) {
      return ctx.reply(
        `⛔ Siz ro'yxatda yo'qsiz.\n\nID raqamingizni adminga yuboring:\n<code>${tid}</code>`,
        { parse_mode: "HTML" },
      );
    }
    const adminHint = isAdmin(tid) ? "\n\nAdmin paneli: /admin" : "";
    return ctx.reply("Quyidagi tugmalardan foydalaning:" + adminHint, mainKeyboard);
  });

  // ─── Cron: 09:00 — checkin eslatma ────────────────────────────────────────
  cron.schedule("0 9 * * *", async () => {
    try {
      const today = todayStr();
      if (await isHoliday(today)) return;

      const users  = await db.select().from(usersTable).where(eq(usersTable.isActive, true));
      const done   = await db.select({ tid: attendanceTable.telegramId })
        .from(attendanceTable).where(eq(attendanceTable.date, today));
      const doneSet = new Set(done.map(d => d.tid));

      for (const u of users) {
        if (doneSet.has(u.telegramId)) continue;
        try { await bot.telegram.sendMessage(u.telegramId, `⏰ ${u.name}, ish boshlandi! ✅ Keldim tugmasini bosing.`); }
        catch { /* ignore */ }
      }
    } catch (e) { logger.error({ e }, "09:00 eslatma xato"); }
  }, { timezone: TZ });

  // ─── Cron: 18:00 — checkout eslatma ───────────────────────────────────────
  cron.schedule("0 18 * * *", async () => {
    try {
      const today = todayStr();
      const rows  = await db.execute(sql`
        SELECT u.telegram_id, u.name FROM bot_users u
        JOIN attendance a ON a.telegram_id = u.telegram_id AND a.date = ${today}
        WHERE u.is_active = true AND a.arrived_at IS NOT NULL AND a.left_at IS NULL
      `);
      for (const r of rows.rows as { telegram_id: number; name: string }[]) {
        try { await bot.telegram.sendMessage(r.telegram_id, `🔔 ${r.name}, ish vaqti tugadi! ❌ Ketdim bosing.`); }
        catch { /* ignore */ }
      }
    } catch (e) { logger.error({ e }, "18:00 eslatma xato"); }
  }, { timezone: TZ });

  // ─── Cron: 18:30 — kunlik hisobot ─────────────────────────────────────────
  cron.schedule("30 18 * * *", async () => {
    try {
      const today   = todayStr();
      const dateStr = nowTZ().format("DD.MM.YYYY");
      if (await isHoliday(today)) return;

      const rows = await db.execute(sql`
        SELECT u.name, a.arrived_at, a.left_at, a.total_hours, a.late_minutes
        FROM bot_users u
        LEFT JOIN attendance a ON a.telegram_id = u.telegram_id AND a.date = ${today}
        WHERE u.is_active = true
        ORDER BY a.arrived_at ASC NULLS LAST, u.name
      `);
      const all = rows.rows as {
        name: string; arrived_at: string | null;
        left_at: string | null; total_hours: string | null; late_minutes: number | null;
      }[];

      const came    = all.filter(r => r.arrived_at);
      const notCame = all.filter(r => !r.arrived_at);

      const cameLines = came.map(r => {
        const arr  = dayjs(r.arrived_at!).tz(TZ).format("HH:mm");
        const left = r.left_at ? dayjs(r.left_at).tz(TZ).format("HH:mm") : "?";
        const h    = r.total_hours ? `${Number(r.total_hours).toFixed(1)}h` : "—";
        const late = r.late_minutes && r.late_minutes > 0 ? ` ⚠️${r.late_minutes}min` : "";
        return `✅ ${r.name}: ${arr}–${left} (${h})${late}`;
      }).join("\n");

      let text = `📋 Kunlik hisobot — ${dateStr}\n`;
      text += `✅ Keldi: ${came.length} | ❌ Kelmadi: ${notCame.length}\n\n`;
      if (cameLines) text += `${cameLines}\n\n`;
      if (notCame.length) text += `Kelmaganlar: ${notCame.map(r => r.name).join(", ")}`;

      await toGroup(text);
      try { await bot.telegram.sendMessage(ADMIN_ID, text); } catch { /* ignore */ }
    } catch (e) { logger.error({ e }, "Kunlik hisobot xato"); }
  }, { timezone: TZ });

  // ─── Ishga tushirish ───────────────────────────────────────────────────────
  await bot.launch();
  logger.info({ ADMIN_ID }, "✅ Telegram bot ishga tushdi");

  process.once("SIGINT",  () => bot.stop("SIGINT"));
  process.once("SIGTERM", () => bot.stop("SIGTERM"));
  return bot;
}
