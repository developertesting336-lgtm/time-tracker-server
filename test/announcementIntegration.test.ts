import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import pg from 'pg'

const TEST_DB_URL = process.env.TEST_DATABASE_URL
const describePg = TEST_DB_URL ? describe : describe.skip

describePg('Announcements real-Postgres integration', () => {
  let pool: pg.Pool

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB_URL
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-announcements-123456'
    const { initDb } = await import('../src/db.js')
    await initDb()
    pool = new pg.Pool({ connectionString: TEST_DB_URL })
  })

  afterAll(async () => {
    if (pool) await pool.end()
  })

  async function setupUsersFixture() {
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const saRes = await pool.query<{ id: string }>(
      `INSERT INTO users (email, name, password_hash, role, is_active, status, scope_mode)
       VALUES ($1, $2, 'hash', 'super_admin', true, 'active', 'all') RETURNING id`,
      [`ann-sa-${suffix}@example.com`, `Super ${suffix}`]
    )
    const adminARes = await pool.query<{ id: string }>(
      `INSERT INTO users (email, name, password_hash, role, is_active, status, scope_mode)
       VALUES ($1, $2, 'hash', 'admin', true, 'active', 'assigned') RETURNING id`,
      [`ann-adma-${suffix}@example.com`, `AdminA ${suffix}`]
    )
    const adminBRes = await pool.query<{ id: string }>(
      `INSERT INTO users (email, name, password_hash, role, is_active, status, scope_mode)
       VALUES ($1, $2, 'hash', 'admin', true, 'active', 'all') RETURNING id`,
      [`ann-admb-${suffix}@example.com`, `AdminB ${suffix}`]
    )
    const adminAId = adminARes.rows[0].id
    const adminBId = adminBRes.rows[0].id
    const saId = saRes.rows[0].id

    const userInTeamRes = await pool.query<{ id: string }>(
      `INSERT INTO users (email, name, password_hash, role, admin_id, is_active, status)
       VALUES ($1, $2, 'hash', 'user', $3, true, 'active') RETURNING id`,
      [`ann-u1-${suffix}@example.com`, `TeamUser ${suffix}`, adminAId]
    )
    const userOtherRes = await pool.query<{ id: string }>(
      `INSERT INTO users (email, name, password_hash, role, admin_id, is_active, status)
       VALUES ($1, $2, 'hash', 'user', $3, true, 'active') RETURNING id`,
      [`ann-u2-${suffix}@example.com`, `OtherUser ${suffix}`, adminBId]
    )
    const userInactiveRes = await pool.query<{ id: string }>(
      `INSERT INTO users (email, name, password_hash, role, admin_id, is_active, status)
       VALUES ($1, $2, 'hash', 'user', $3, false, 'blocked') RETURNING id`,
      [`ann-u3-${suffix}@example.com`, `InactiveUser ${suffix}`, adminAId]
    )

    const allUserIds = [
      saId,
      adminAId,
      adminBId,
      userInTeamRes.rows[0].id,
      userOtherRes.rows[0].id,
      userInactiveRes.rows[0].id
    ]

    return {
      saId,
      adminAId,
      adminBId,
      userInTeamId: userInTeamRes.rows[0].id,
      userOtherId: userOtherRes.rows[0].id,
      userInactiveId: userInactiveRes.rows[0].id,
      cleanup: async () => {
        await pool.query(`DELETE FROM announcements WHERE created_by = ANY($1::uuid[])`, [
          allUserIds
        ])
        await pool.query(`DELETE FROM notifications WHERE user_id = ANY($1::uuid[])`, [allUserIds])
        await pool.query(`DELETE FROM audit_logs WHERE actor_id = ANY($1::uuid[])`, [allUserIds])
        await pool.query(`DELETE FROM users WHERE id = ANY($1::uuid[])`, [allUserIds])
      }
    }
  }

  it('1. enforces everyone/my_team/selected visibility for 3+ users and excludes inactive users', async () => {
    const fx = await setupUsersFixture()
    try {
      const { createAnnouncement, listVisibleAnnouncements, getVisibleAnnouncementById } =
        await import('../src/services/announcementService.js')

      const ev = await createAnnouncement({
        actorId: fx.adminAId,
        actorRole: 'admin',
        title: 'Everyone Notice',
        body: 'All active',
        category: 'general',
        is_pinned: false,
        is_important: false,
        audience_type: 'everyone'
      })
      const team = await createAnnouncement({
        actorId: fx.adminAId,
        actorRole: 'admin',
        title: 'Team A Notice',
        body: 'Team A only',
        category: 'policy',
        is_pinned: false,
        is_important: false,
        audience_type: 'my_team'
      })
      const sel = await createAnnouncement({
        actorId: fx.saId,
        actorRole: 'super_admin',
        title: 'Selected Notice',
        body: 'Selected only',
        category: 'hr',
        is_pinned: false,
        is_important: false,
        audience_type: 'selected',
        selected_user_ids: [fx.userOtherId]
      })

      const teamUserList = await listVisibleAnnouncements({
        viewerId: fx.userInTeamId,
        page: 1,
        pageSize: 20
      })
      expect(teamUserList.items.map((x) => x.id)).toContain(ev.announcement.id)
      expect(teamUserList.items.map((x) => x.id)).toContain(team.announcement.id)
      expect(teamUserList.items.map((x) => x.id)).not.toContain(sel.announcement.id)

      const otherUserList = await listVisibleAnnouncements({
        viewerId: fx.userOtherId,
        page: 1,
        pageSize: 20
      })
      expect(otherUserList.items.map((x) => x.id)).toContain(ev.announcement.id)
      expect(otherUserList.items.map((x) => x.id)).not.toContain(team.announcement.id)
      expect(otherUserList.items.map((x) => x.id)).toContain(sel.announcement.id)

      // Inactive user sees nothing and gets 404 on detail
      const inactiveList = await listVisibleAnnouncements({
        viewerId: fx.userInactiveId,
        page: 1,
        pageSize: 20
      })
      expect(inactiveList.items).toHaveLength(0)
      await expect(
        getVisibleAnnouncementById(fx.userInactiveId, ev.announcement.id)
      ).rejects.toMatchObject({ status: 404 })
    } finally {
      await fx.cleanup()
    }
  })

  it('2. scheduled announcement is invisible until publish_at and visible after DB publish_at passes', async () => {
    const fx = await setupUsersFixture()
    try {
      const { createAnnouncement, listVisibleAnnouncements, getVisibleAnnouncementById } =
        await import('../src/services/announcementService.js')

      const futureIso = new Date(Date.now() + 3600_000).toISOString()
      const created = await createAnnouncement({
        actorId: fx.adminAId,
        actorRole: 'admin',
        title: 'Scheduled Future',
        body: 'Wait for it',
        category: 'event',
        is_pinned: false,
        is_important: false,
        audience_type: 'everyone',
        publish_at: futureIso
      })

      expect(created.announcement.status).toBe('scheduled')
      const beforeList = await listVisibleAnnouncements({
        viewerId: fx.userInTeamId,
        page: 1,
        pageSize: 20
      })
      expect(beforeList.items.map((x) => x.id)).not.toContain(created.announcement.id)
      await expect(
        getVisibleAnnouncementById(fx.userInTeamId, created.announcement.id)
      ).rejects.toMatchObject({ status: 404 })

      // Move publish_at to the past in DB
      await pool.query(
        `UPDATE announcements SET publish_at = now() - interval '5 seconds' WHERE id = $1`,
        [created.announcement.id]
      )
      const afterList = await listVisibleAnnouncements({
        viewerId: fx.userInTeamId,
        page: 1,
        pageSize: 20
      })
      expect(afterList.items.map((x) => x.id)).toContain(created.announcement.id)
    } finally {
      await fx.cleanup()
    }
  })

  it('3. read idempotency, unread-count, read-all, and per-user isolation', async () => {
    const fx = await setupUsersFixture()
    try {
      const {
        createAnnouncement,
        markAnnouncementRead,
        markAllAnnouncementsRead,
        getAnnouncementUnreadCount
      } = await import('../src/services/announcementService.js')

      const a1 = await createAnnouncement({
        actorId: fx.saId,
        actorRole: 'super_admin',
        title: 'First',
        body: 'One',
        category: 'general',
        is_pinned: false,
        is_important: false,
        audience_type: 'everyone'
      })
      const a2 = await createAnnouncement({
        actorId: fx.saId,
        actorRole: 'super_admin',
        title: 'Second',
        body: 'Two',
        category: 'general',
        is_pinned: false,
        is_important: false,
        audience_type: 'everyone'
      })

      const beforeCount = await getAnnouncementUnreadCount(fx.userInTeamId)
      expect(beforeCount.unread_count).toBeGreaterThanOrEqual(2)

      // Idempotent read
      await markAnnouncementRead(fx.userInTeamId, a1.announcement.id)
      await markAnnouncementRead(fx.userInTeamId, a1.announcement.id)
      expect((await getAnnouncementUnreadCount(fx.userInTeamId)).unread_count).toBe(
        beforeCount.unread_count - 1
      )
      // Other user still unread
      expect((await getAnnouncementUnreadCount(fx.userOtherId)).unread_count).toBe(
        beforeCount.unread_count
      )

      const markedAll = await markAllAnnouncementsRead(fx.userInTeamId)
      expect(markedAll.marked_count).toBeGreaterThanOrEqual(1)
      expect((await getAnnouncementUnreadCount(fx.userInTeamId)).unread_count).toBe(0)
      expect((await getAnnouncementUnreadCount(fx.userOtherId)).unread_count).toBeGreaterThanOrEqual(
        2
      )
      expect(a2.announcement.id).toBeTruthy()
    } finally {
      await fx.cleanup()
    }
  })

  it('4. pinned ordering and pagination totals', async () => {
    const fx = await setupUsersFixture()
    try {
      const { createAnnouncement, listVisibleAnnouncements } = await import(
        '../src/services/announcementService.js'
      )

      const unpinned = await createAnnouncement({
        actorId: fx.saId,
        actorRole: 'super_admin',
        title: 'Unpinned Newer',
        body: 'Body',
        category: 'general',
        is_pinned: false,
        is_important: false,
        audience_type: 'selected',
        selected_user_ids: [fx.userInTeamId]
      })
      const pinned = await createAnnouncement({
        actorId: fx.saId,
        actorRole: 'super_admin',
        title: 'Pinned Older',
        body: 'Body',
        category: 'general',
        is_pinned: true,
        is_important: false,
        audience_type: 'selected',
        selected_user_ids: [fx.userInTeamId]
      })
      await pool.query(
        `UPDATE announcements SET publish_at = now() - interval '10 minutes' WHERE id = $1`,
        [pinned.announcement.id]
      )

      const p1 = await listVisibleAnnouncements({
        viewerId: fx.userInTeamId,
        page: 1,
        pageSize: 1
      })
      expect(p1.total).toBeGreaterThanOrEqual(2)
      expect(p1.items[0].id).toBe(pinned.announcement.id)
      const p2 = await listVisibleAnnouncements({
        viewerId: fx.userInTeamId,
        page: 2,
        pageSize: 1
      })
      expect(p2.items[0].id).toBe(unpinned.announcement.id)
    } finally {
      await fx.cleanup()
    }
  })

  it('5. important announcement creates notifications once (creator & inactive excluded), none for non-important', async () => {
    const fx = await setupUsersFixture()
    try {
      const { createAnnouncement } = await import('../src/services/announcementService.js')
      const { listNotifications } = await import('../src/services/notificationService.js')

      await createAnnouncement({
        actorId: fx.adminAId,
        actorRole: 'admin',
        title: 'Non-Important',
        body: 'SECRET_BODY_NO_NOTIF',
        category: 'general',
        is_pinned: false,
        is_important: false,
        audience_type: 'everyone'
      })
      expect(
        (await listNotifications({ userId: fx.userInTeamId, limit: 20 })).items.filter(
          (n) => n.type === 'announcement_published'
        )
      ).toHaveLength(0)

      await createAnnouncement({
        actorId: fx.adminAId,
        actorRole: 'admin',
        title: 'Important Immediate',
        body: 'SECRET_BODY_IMPORTANT',
        category: 'policy',
        is_pinned: false,
        is_important: true,
        audience_type: 'my_team'
      })

      const teamNotifs = (
        await listNotifications({ userId: fx.userInTeamId, limit: 20 })
      ).items.filter((n) => n.type === 'announcement_published')
      expect(teamNotifs).toHaveLength(1)
      expect(teamNotifs[0].title).toBe('Important Immediate')
      expect(teamNotifs[0].message).toBe('Policy')
      expect(teamNotifs[0].link).toBe('announcements')
      expect(JSON.stringify(teamNotifs)).not.toContain('SECRET_BODY_IMPORTANT')

      // Creator and inactive and other-team user get 0
      expect(
        (await listNotifications({ userId: fx.adminAId, limit: 20 })).items.filter(
          (n) => n.type === 'announcement_published'
        )
      ).toHaveLength(0)
      expect(
        (await listNotifications({ userId: fx.userInactiveId, limit: 20 })).items.filter(
          (n) => n.type === 'announcement_published'
        )
      ).toHaveLength(0)
      expect(
        (await listNotifications({ userId: fx.userOtherId, limit: 20 })).items.filter(
          (n) => n.type === 'announcement_published'
        )
      ).toHaveLength(0)
    } finally {
      await fx.cleanup()
    }
  })

  it('6. deliverDueAnnouncements notifies once, calling twice or concurrently does not duplicate', async () => {
    const fx = await setupUsersFixture()
    try {
      const { createAnnouncement, deliverDueAnnouncements } = await import(
        '../src/services/announcementService.js'
      )
      const { listNotifications } = await import('../src/services/notificationService.js')

      const futureIso = new Date(Date.now() + 3600_000).toISOString()
      const sched = await createAnnouncement({
        actorId: fx.saId,
        actorRole: 'super_admin',
        title: 'Scheduled Important',
        body: 'Important scheduled body',
        category: 'maintenance',
        is_pinned: false,
        is_important: true,
        audience_type: 'selected',
        selected_user_ids: [fx.userInTeamId],
        publish_at: futureIso
      })

      await pool.query(
        `UPDATE announcements SET publish_at = now() - interval '2 seconds' WHERE id = $1`,
        [sched.announcement.id]
      )

      const [r1, r2] = await Promise.all([deliverDueAnnouncements(), deliverDueAnnouncements()])
      expect(r1.delivered_announcements + r2.delivered_announcements).toBe(1)

      const r3 = await deliverDueAnnouncements()
      expect(r3.delivered_announcements).toBe(0)

      const notifs = (
        await listNotifications({ userId: fx.userInTeamId, limit: 20 })
      ).items.filter((n) => n.type === 'announcement_published')
      expect(notifs).toHaveLength(1)
    } finally {
      await fx.cleanup()
    }
  })

  it('7. edit after publish cannot change publish_at and editing does not re-notify', async () => {
    const fx = await setupUsersFixture()
    try {
      const { createAnnouncement, updateAnnouncement } = await import(
        '../src/services/announcementService.js'
      )
      const { listNotifications } = await import('../src/services/notificationService.js')

      const created = await createAnnouncement({
        actorId: fx.saId,
        actorRole: 'super_admin',
        title: 'Published Important',
        body: 'Body 1',
        category: 'hr',
        is_pinned: false,
        is_important: true,
        audience_type: 'selected',
        selected_user_ids: [fx.userInTeamId]
      })

      await expect(
        updateAnnouncement({
          actorId: fx.saId,
          actorRole: 'super_admin',
          announcementId: created.announcement.id,
          publish_at: new Date(Date.now() + 3600_000).toISOString()
        })
      ).rejects.toMatchObject({ status: 400 })

      await updateAnnouncement({
        actorId: fx.saId,
        actorRole: 'super_admin',
        announcementId: created.announcement.id,
        title: 'Edited Important'
      })

      const notifs = (
        await listNotifications({ userId: fx.userInTeamId, limit: 20 })
      ).items.filter((n) => n.type === 'announcement_published')
      expect(notifs).toHaveLength(1)
    } finally {
      await fx.cleanup()
    }
  })

  it('8 & 9. manage list ownership, super_admin sees all with creator names, preserves created_by and sets updated_by on edit', async () => {
    const fx = await setupUsersFixture()
    try {
      const {
        createAnnouncement,
        listManagedAnnouncements,
        updateAnnouncement,
        deleteAnnouncement
      } = await import('../src/services/announcementService.js')

      const a = await createAnnouncement({
        actorId: fx.adminAId,
        actorRole: 'admin',
        title: 'By A',
        body: 'Body A',
        category: 'general',
        is_pinned: false,
        is_important: false,
        audience_type: 'my_team'
      })
      const b = await createAnnouncement({
        actorId: fx.adminBId,
        actorRole: 'admin',
        title: 'By B',
        body: 'Body B',
        category: 'general',
        is_pinned: false,
        is_important: false,
        audience_type: 'everyone'
      })

      const listA = await listManagedAnnouncements({
        actorId: fx.adminAId,
        actorRole: 'admin',
        page: 1,
        pageSize: 20,
        scope: 'all'
      })
      expect(listA.items.map((x) => x.id)).toEqual([a.announcement.id])

      const listSA = await listManagedAnnouncements({
        actorId: fx.saId,
        actorRole: 'super_admin',
        page: 1,
        pageSize: 20,
        scope: 'all'
      })
      expect(listSA.items.some((x) => x.id === a.announcement.id && x.creator_name.includes('AdminA'))).toBe(true)
      expect(listSA.items.some((x) => x.id === b.announcement.id && x.creator_name.includes('AdminB'))).toBe(true)

      await expect(
        updateAnnouncement({
          actorId: fx.adminAId,
          actorRole: 'admin',
          announcementId: b.announcement.id,
          title: 'Hijack'
        })
      ).rejects.toMatchObject({ status: 403 })

      await expect(
        deleteAnnouncement({
          actorId: fx.adminAId,
          actorRole: 'admin',
          announcementId: b.announcement.id
        })
      ).rejects.toMatchObject({ status: 403 })

      const editedBySA = await updateAnnouncement({
        actorId: fx.saId,
        actorRole: 'super_admin',
        announcementId: b.announcement.id,
        title: 'Edited By SA'
      })
      expect(editedBySA.announcement.created_by).toBe(fx.adminBId)
      const dbRow = await pool.query<{ created_by: string; updated_by: string }>(
        `SELECT created_by, updated_by FROM announcements WHERE id = $1`,
        [b.announcement.id]
      )
      expect(dbRow.rows[0]).toEqual({ created_by: fx.adminBId, updated_by: fx.saId })
    } finally {
      await fx.cleanup()
    }
  })

  it('10. important announcement by super_admin excludes super_admin; by admin notifies super_admin per audience', async () => {
    const fx = await setupUsersFixture()
    try {
      const { createAnnouncement } = await import('../src/services/announcementService.js')
      const { listNotifications } = await import('../src/services/notificationService.js')

      await createAnnouncement({
        actorId: fx.saId,
        actorRole: 'super_admin',
        title: 'SA Important',
        body: 'Body',
        category: 'achievement',
        is_pinned: false,
        is_important: true,
        audience_type: 'everyone'
      })
      expect(
        (await listNotifications({ userId: fx.saId, limit: 20 })).items.filter(
          (n) => n.type === 'announcement_published' && n.title === 'SA Important'
        )
      ).toHaveLength(0)
      expect(
        (await listNotifications({ userId: fx.adminAId, limit: 20 })).items.filter(
          (n) => n.type === 'announcement_published' && n.title === 'SA Important'
        )
      ).toHaveLength(1)

      await createAnnouncement({
        actorId: fx.adminAId,
        actorRole: 'admin',
        title: 'AdminA Everyone',
        body: 'Body',
        category: 'general',
        is_pinned: false,
        is_important: true,
        audience_type: 'everyone'
      })
      expect(
        (await listNotifications({ userId: fx.saId, limit: 20 })).items.filter(
          (n) => n.type === 'announcement_published' && n.title === 'AdminA Everyone'
        )
      ).toHaveLength(1)
    } finally {
      await fx.cleanup()
    }
  })

  it('11 & 12. delete cascades audience and reads; manage list read counts & audience sizes are accurate', async () => {
    const fx = await setupUsersFixture()
    try {
      const {
        createAnnouncement,
        markAnnouncementRead,
        listManagedAnnouncements,
        deleteAnnouncement
      } = await import('../src/services/announcementService.js')

      const created = await createAnnouncement({
        actorId: fx.saId,
        actorRole: 'super_admin',
        title: 'Selected With Reads',
        body: 'Body',
        category: 'general',
        is_pinned: false,
        is_important: false,
        audience_type: 'selected',
        selected_user_ids: [fx.userInTeamId, fx.userOtherId]
      })

      await markAnnouncementRead(fx.userInTeamId, created.announcement.id)
      const list = await listManagedAnnouncements({
        actorId: fx.saId,
        actorRole: 'super_admin',
        page: 1,
        pageSize: 20,
        scope: 'mine'
      })
      const item = list.items.find((x) => x.id === created.announcement.id)!
      expect(item.audience_size).toBe(2)
      expect(item.read_count).toBe(1)

      await deleteAnnouncement({
        actorId: fx.saId,
        actorRole: 'super_admin',
        announcementId: created.announcement.id
      })
      const audCount = await pool.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM announcement_audience_users WHERE announcement_id = $1`,
        [created.announcement.id]
      )
      const readCount = await pool.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM announcement_reads WHERE announcement_id = $1`,
        [created.announcement.id]
      )
      expect(audCount.rows[0].cnt).toBe('0')
      expect(readCount.rows[0].cnt).toBe('0')
    } finally {
      await fx.cleanup()
    }
  })

  it('13. notification title longer than 100 chars is truncated, not rejected', async () => {
    const fx = await setupUsersFixture()
    try {
      const { createAnnouncement } = await import('../src/services/announcementService.js')
      const { listNotifications } = await import('../src/services/notificationService.js')

      const longTitle = 'A'.repeat(140)
      await createAnnouncement({
        actorId: fx.saId,
        actorRole: 'super_admin',
        title: longTitle,
        body: 'Body',
        category: 'general',
        is_pinned: false,
        is_important: true,
        audience_type: 'selected',
        selected_user_ids: [fx.userInTeamId]
      })

      const notifs = (
        await listNotifications({ userId: fx.userInTeamId, limit: 20 })
      ).items.filter((n) => n.type === 'announcement_published')
      expect(notifs).toHaveLength(1)
      expect(notifs[0].title).toBe('A'.repeat(100))
    } finally {
      await fx.cleanup()
    }
  })

  it('14. audit_logs records create, update, and delete with actor/target/category/audience and never title or body', async () => {
    const fx = await setupUsersFixture()
    try {
      const { createAnnouncement, updateAnnouncement, deleteAnnouncement } = await import(
        '../src/services/announcementService.js'
      )

      const secretTitle = 'TOP_SECRET_ANN_TITLE_999'
      const secretBody = 'TOP_SECRET_ANN_BODY_888'
      const editedTitle = 'EDITED_SECRET_TITLE_777'
      const editedBody = 'EDITED_SECRET_BODY_666'

      const created = await createAnnouncement({
        actorId: fx.saId,
        actorRole: 'super_admin',
        title: secretTitle,
        body: secretBody,
        category: 'policy',
        is_pinned: false,
        is_important: false,
        audience_type: 'everyone'
      })

      await updateAnnouncement({
        actorId: fx.saId,
        actorRole: 'super_admin',
        announcementId: created.announcement.id,
        title: editedTitle,
        body: editedBody,
        category: 'hr'
      })

      await deleteAnnouncement({
        actorId: fx.saId,
        actorRole: 'super_admin',
        announcementId: created.announcement.id
      })

      const auditRes = await pool.query<{
        action: string
        actor_id: string
        target_type: string
        target_id: string
        metadata: Record<string, unknown>
      }>(
        `SELECT action, actor_id, target_type, target_id, metadata
         FROM audit_logs
         WHERE target_type = 'announcement' AND target_id = $1
         ORDER BY created_at ASC`,
        [created.announcement.id]
      )

      expect(auditRes.rows.map((r) => r.action)).toEqual([
        'announcement.create',
        'announcement.update',
        'announcement.delete'
      ])
      expect(auditRes.rows.every((r) => r.actor_id === fx.saId)).toBe(true)
      expect(auditRes.rows[0].metadata).toMatchObject({
        actor_role: 'super_admin',
        category: 'policy',
        audience_type: 'everyone'
      })
      expect(auditRes.rows[1].metadata).toMatchObject({
        actor_role: 'super_admin',
        category: 'hr',
        audience_type: 'everyone'
      })
      expect(auditRes.rows[2].metadata).toMatchObject({
        actor_role: 'super_admin',
        category: 'hr'
      })

      const serialized = JSON.stringify(auditRes.rows)
      expect(serialized).not.toContain(secretTitle)
      expect(serialized).not.toContain(secretBody)
      expect(serialized).not.toContain(editedTitle)
      expect(serialized).not.toContain(editedBody)
    } finally {
      await fx.cleanup()
    }
  })
})
