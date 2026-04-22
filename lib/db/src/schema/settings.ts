import { pgTable, text } from "drizzle-orm/pg-core";

export const settingsTable = pgTable("bot_settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
});

export type Setting = typeof settingsTable.$inferSelect;
