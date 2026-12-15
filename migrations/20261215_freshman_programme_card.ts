import { randomUUID } from 'node:crypto'

import { sql, type MigrateUpArgs, type MigrateDownArgs } from '@payloadcms/db-postgres'

/**
 * Inserts the Freshman (H&S) card as the first entry in the UG programmes
 * list on the homepage. Shifts all existing UG rows up by 1 to make room at
 * _order = 1. Idempotent: skips the insert if a row with item_id = 'hs'
 * already exists on the same parent.
 */
export async function up({ db, payload }: MigrateUpArgs): Promise<void> {
  // Resolve the single home_programs global row.
  const parentRes = await db.execute(sql`
    SELECT "id" FROM "payload"."home_programs" LIMIT 1
  `)

  if (!parentRes.rows.length) {
    payload.logger.warn('home_programs: no row found — skipping Freshman card insert')
    return
  }

  const parentId = (parentRes.rows[0] as { id: number }).id

  // Guard: skip if the card already exists.
  const existing = await db.execute(sql`
    SELECT 1 FROM "payload"."home_programs_ug"
    WHERE "_parent_id" = ${parentId} AND "item_id" = ${'hs'}
    LIMIT 1
  `)

  if (existing.rows.length) {
    payload.logger.info('home_programs_ug: Freshman card already present — skipping')
    return
  }

  // Shift all existing rows up by 1 to free slot 1.
  await db.execute(sql`
    UPDATE "payload"."home_programs_ug"
    SET "_order" = "_order" + 1
    WHERE "_parent_id" = ${parentId}
  `)

  // Insert Freshman as the first card (_order = 1).
  await db.execute(sql`
    INSERT INTO "payload"."home_programs_ug"
      ("_order", "_parent_id", "id", "slug", "dept", "name", "meta", "desc", "accent", "item_id")
    VALUES
      (${1}, ${parentId}, ${randomUUID()}, ${'hs'}, ${'H&S'}, ${'Freshman'}, ${'B.Tech · 1 Year'},
       ${'STEM foundation — mathematics, physics, chemistry, communication and critical thinking before you specialise.'},
       ${'green'}, ${'hs'})
  `)

  payload.logger.info(`home_programs_ug: Freshman card inserted at position 1 (parent=${parentId})`)
}

export async function down({ db, payload }: MigrateDownArgs): Promise<void> {
  const parentRes = await db.execute(sql`
    SELECT "id" FROM "payload"."home_programs" LIMIT 1
  `)
  if (!parentRes.rows.length) return

  const parentId = (parentRes.rows[0] as { id: number }).id

  await db.execute(sql`
    DELETE FROM "payload"."home_programs_ug"
    WHERE "_parent_id" = ${parentId} AND "item_id" = ${'hs'}
  `)

  // Shift remaining rows back down.
  await db.execute(sql`
    UPDATE "payload"."home_programs_ug"
    SET "_order" = "_order" - 1
    WHERE "_parent_id" = ${parentId} AND "_order" > 1
  `)

  payload.logger.info('home_programs_ug: Freshman card removed')
}
