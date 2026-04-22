import { pgTable, date, text } from "drizzle-orm/pg-core";

export const holidaysTable = pgTable("holidays", {
  date: date("date").primaryKey(),
  name: text("name").notNull(),
});

export type Holiday = typeof holidaysTable.$inferSelect;
