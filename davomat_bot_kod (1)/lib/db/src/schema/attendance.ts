import { pgTable, serial, bigint, date, timestamp, numeric } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";
import { usersTable } from "./users";

export const attendanceTable = pgTable("attendance", {
  id: serial("id").primaryKey(),
  telegramId: bigint("telegram_id", { mode: "number" })
    .notNull()
    .references(() => usersTable.telegramId),
  date: date("date").notNull(),
  arrivedAt: timestamp("arrived_at"),
  leftAt: timestamp("left_at"),
  totalHours: numeric("total_hours", { precision: 5, scale: 2 }),
});

export const insertAttendanceSchema = createInsertSchema(attendanceTable).omit({ id: true, totalHours: true, leftAt: true });
export type InsertAttendance = z.infer<typeof insertAttendanceSchema>;
export type Attendance = typeof attendanceTable.$inferSelect;
