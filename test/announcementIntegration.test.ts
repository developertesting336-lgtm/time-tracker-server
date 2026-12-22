import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import pg from 'pg'
import {
  InMemoryAnnouncementStorage,
  setAnnouncementStorageForTest
} from '../src/services/announcementStorage.js'

const TEST_DB_URL = process.env.TEST_DATABASE_URL
const describePg = TEST_DB_URL ? describe : describe.skip

const PDF_BYTES = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n')
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00])

describePg('Announcements real-Postgres integration (slim + attachments)', () => {
  let pool: pg.Pool
  let fakeStorage: InMemoryAnnouncementStorage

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

  beforeEach(() => {
    fakeStorage = new InMemoryAnnouncementStorage()
    setAnnouncementStorageForTest(fakeStorage)
  })

  afterEach(() => {
    setAnnouncementStorageForTest(null)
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
    const userRes = await pool.query<{ id: string }>(
      `INSERT INTO users (email, name, password_hash, role, admin_id, is_active, status)
       VALUES ($1, $2, 'hash', 'user', $3, true, 'active') RETURNING id`,
      [`ann-u1-${suffix}@example.com`, `User1 ${suffix}`, adminARes.rows[0].id]
    )
    const otherUserRes = await pool.query<{ id: string }>(
      `INSERT INTO users (email, name, password_hash, role, is_active, status)
       VALUES ($1, $2, 'hash', 'user', true, 'active') RETURNING id`,
      [`ann-u3-${suffix}@example.com`, `OtherUser ${suffix}`]
    )
    const inactiveRes = await pool.query<{ id: string }>(
      `INSERT INTO users (email, name, password_hash, role, is_active, status)
       VALUES ($1, $2, 'hash', 'user', false, 'blocked') RETURNING id`,
      [`ann-u2-${suffix}@example.com`, `Inactive ${suffix}`]
    )

    const allUserIds = [
      saRes.rows[0].id,
      adminARes.rows[0].id,
      userRes.rows[0].id,
      otherUserRes.rows[0].id,
      inactiveRes.rows[0].id
    ]

    return {
      saId: saRes.rows[0].id,
      adminAId: adminARes.rows[0].id,
      userId: userRes.rows[0].id,
      otherUserId: otherUserRes.rows[0].id,
      inactiveId: inactiveRes.rows[0].id,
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

  it('creates announcement with attachments, notifies all active users except creator, sorts newest first, and tracks reads', async () => {
    const fx = await setupUsersFixture()
    try {
      const {
        createAnnouncement,
        getAnnouncementDashboard,
        getAnnouncementUnreadCount,
        listVisibleAnnouncements,
        markAllAnnouncementsRead,
        markAnnouncementRead
      } = await import('../src/services/announcementService.js')
      const { listNotifications } = await import('../src/services/notificationService.js')

      const first = await createAnnouncement({
        actorId: fx.adminAId,
        actorRole: 'admin',
        title: 'First Announcement',
        body: 'First body',
        files: [{ buffer: PDF_BYTES, originalname: 'handbook.pdf' }]
      })
      expect(first.announcement.attachments).toHaveLength(1)
      expect(first.announcement.attachments[0].file_name).toBe('handbook.pdf')
      expect(fakeStorage.objects.size).toBe(1)

      const second = await createAnnouncement({
        actorId: fx.saId,
        actorRole: 'super_admin',
        title: 'Second Announcement',
        body: 'Second body'
      })

      // Visible immediately to active users, newest first; inactive user gets empty list
      const visible = await listVisibleAnnouncements({
        viewerId: fx.userId,
        page: 1,
        pageSize: 20
      })
      const ours = visible.items.filter(
        (i) => i.id === first.announcement.id || i.id === second.announcement.id
      )
      expect(ours.map((i) => i.id)).toEqual([second.announcement.id, first.announcement.id])
      expect(ours[1].attachments).toHaveLength(1)

      const inactiveVisible = await listVisibleAnnouncements({
        viewerId: fx.inactiveId,
        page: 1,
        pageSize: 20
      })
      expect(inactiveVisible.items).toHaveLength(0)

      // Dashboard returns latest items newest first
      const dash = await getAnnouncementDashboard(fx.userId)
      expect(dash.items[0].id).toBe(second.announcement.id)

      // Creator is NOT notified; other active users ARE notified with type='announcement', link='announcements'
      const adminNotifs = (await listNotifications({ userId: fx.adminAId, limit: 20 })).items
      expect(adminNotifs.some((n) => n.message === 'First Announcement')).toBe(false)
      expect(
        adminNotifs.some(
          (n) =>
            n.type === 'announcement' &&
            n.link === 'announcements' &&
            n.message === 'Second Announcement'
        )
      ).toBe(true)

      const userNotifs = (await listNotifications({ userId: fx.userId, limit: 20 })).items
      expect(
        userNotifs.filter((n) => n.type === 'announcement' && n.link === 'announcements').length
      ).toBeGreaterThanOrEqual(2)

      // Read tracking + unread count
      const beforeUnread = (await getAnnouncementUnreadCount(fx.userId)).unread_count
      expect(beforeUnread).toBeGreaterThanOrEqual(2)
      await markAnnouncementRead({ viewerId: fx.userId, announcementId: first.announcement.id })
      expect((await getAnnouncementUnreadCount(fx.userId)).unread_count).toBe(beforeUnread - 1)
      await markAllAnnouncementsRead(fx.userId)
      expect((await getAnnouncementUnreadCount(fx.userId)).unread_count).toBe(0)
    } finally {
      await fx.cleanup()
    }
  })

  it('edits attachments (keep/remove/add), issues signed URLs, deletes storage objects on delete, and omits title/body from audit logs', async () => {
    const fx = await setupUsersFixture()
    try {
      const {
        createAnnouncement,
        deleteAnnouncement,
        getAnnouncementAttachmentSignedUrl,
        getManagedAnnouncementById,
        updateAnnouncement
      } = await import('../src/services/announcementService.js')

      const secretTitle = 'SECRET_TITLE_XYZ'
      const secretBody = 'SECRET_BODY_ABC'

      const created = await createAnnouncement({
        actorId: fx.adminAId,
        actorRole: 'admin',
        title: secretTitle,
        body: secretBody,
        files: [{ buffer: PDF_BYTES, originalname: 'v1.pdf' }]
      })
      const att1 = created.announcement.attachments[0]
      expect(fakeStorage.objects.size).toBe(1)

      // Signed URL works for active user, fails 404 for inactive user
      const signed = await getAnnouncementAttachmentSignedUrl({
        viewerId: fx.userId,
        announcementId: created.announcement.id,
        attachmentId: att1.id
      })
      expect(signed.url).toContain('https://fake-storage.local/sign/')
      await expect(
        getAnnouncementAttachmentSignedUrl({
          viewerId: fx.inactiveId,
          announcementId: created.announcement.id,
          attachmentId: att1.id
        })
      ).rejects.toMatchObject({ status: 404 })

      // Update: replace v1.pdf with img.png (keep_attachment_ids = [])
      const updated = await updateAnnouncement({
        announcementId: created.announcement.id,
        actorId: fx.adminAId,
        actorRole: 'admin',
        title: `${secretTitle}_2`,
        keep_attachment_ids: [],
        files: [{ buffer: PNG_BYTES, originalname: 'img.png' }]
      })
      expect(updated.announcement.attachments).toHaveLength(1)
      expect(updated.announcement.attachments[0].file_name).toBe('img.png')
      // Old PDF was deleted from storage, only new PNG remains
      expect(fakeStorage.objects.size).toBe(1)
      expect(Array.from(fakeStorage.objects.keys())[0]).toContain('.png')

      // Delete removes DB row + storage object
      await deleteAnnouncement({
        announcementId: created.announcement.id,
        actorId: fx.adminAId,
        actorRole: 'admin'
      })
      expect(fakeStorage.objects.size).toBe(0)
      await expect(
        getManagedAnnouncementById({
          actorId: fx.adminAId,
          actorRole: 'admin',
          announcementId: created.announcement.id
        })
      ).rejects.toMatchObject({ status: 404 })

      // Audit logs never contain title or body
      const auditRes = await pool.query<{ metadata: unknown }>(
        `SELECT metadata FROM audit_logs WHERE actor_id = $1 AND action LIKE 'announcement.%'`,
        [fx.adminAId]
      )
      expect(auditRes.rows.length).toBe(3)
      const serialized = JSON.stringify(auditRes.rows)
      expect(serialized).not.toContain(secretTitle)
      expect(serialized).not.toContain(secretBody)
    } finally {
      await fx.cleanup()
    }
  })

  it('enforces audience visibility (all, my_team, users), denies attachment URL to non-audience, scopes notifications, and enforces role rules', async () => {
    const fx = await setupUsersFixture()
    try {
      const {
        createAnnouncement,
        getAnnouncementAttachmentSignedUrl,
        getVisibleAnnouncementById,
        listManagedAnnouncements,
        listVisibleAnnouncements
      } = await import('../src/services/announcementService.js')
      const { listNotifications } = await import('../src/services/notificationService.js')

      // super_admin cannot use my_team; users with only inactive user fails 400
      await expect(
        createAnnouncement({
          actorId: fx.saId,
          actorRole: 'super_admin',
          title: 'Bad Team',
          body: 'Body',
          audience_type: 'my_team'
        })
      ).rejects.toMatchObject({ status: 400 })
      await expect(
        createAnnouncement({
          actorId: fx.saId,
          actorRole: 'super_admin',
          title: 'Inactive Only',
          body: 'Body',
          audience_type: 'users',
          selected_user_ids: [fx.inactiveId]
        })
      ).rejects.toMatchObject({ status: 400 })

      // 1. my_team by adminA -> only fx.userId (adminA's team) sees it & gets notified; fx.otherUserId does not
      const teamAnn = await createAnnouncement({
        actorId: fx.adminAId,
        actorRole: 'admin',
        title: 'Team A Only',
        body: 'Team body',
        audience_type: 'my_team',
        files: [{ buffer: PDF_BYTES, originalname: 'team.pdf' }]
      })
      const teamAttId = teamAnn.announcement.attachments[0].id

      await expect(
        getVisibleAnnouncementById({ viewerId: fx.userId, announcementId: teamAnn.announcement.id })
      ).resolves.toMatchObject({ id: teamAnn.announcement.id })
      await expect(
        getVisibleAnnouncementById({
          viewerId: fx.otherUserId,
          announcementId: teamAnn.announcement.id
        })
      ).rejects.toMatchObject({ status: 404 })

      // Attachment signed URL allowed for team user, denied (404) for non-audience user
      await expect(
        getAnnouncementAttachmentSignedUrl({
          viewerId: fx.userId,
          announcementId: teamAnn.announcement.id,
          attachmentId: teamAttId
        })
      ).resolves.toMatchObject({ file_name: 'team.pdf' })
      await expect(
        getAnnouncementAttachmentSignedUrl({
          viewerId: fx.otherUserId,
          announcementId: teamAnn.announcement.id,
          attachmentId: teamAttId
        })
      ).rejects.toMatchObject({ status: 404 })

      // 2. users by super_admin -> only fx.otherUserId sees it & gets notified
      const usersAnn = await createAnnouncement({
        actorId: fx.saId,
        actorRole: 'super_admin',
        title: 'Selected Only',
        body: 'Direct body',
        audience_type: 'users',
        selected_user_ids: [fx.otherUserId]
      })
      const teamUserList = await listVisibleAnnouncements({
        viewerId: fx.userId,
        page: 1,
        pageSize: 20
      })
      expect(teamUserList.items.some((i) => i.id === teamAnn.announcement.id)).toBe(true)
      expect(teamUserList.items.some((i) => i.id === usersAnn.announcement.id)).toBe(false)

      const otherUserList = await listVisibleAnnouncements({
        viewerId: fx.otherUserId,
        page: 1,
        pageSize: 20
      })
      expect(otherUserList.items.some((i) => i.id === teamAnn.announcement.id)).toBe(false)
      expect(otherUserList.items.some((i) => i.id === usersAnn.announcement.id)).toBe(true)

      // Notifications went only to resolved audience
      const teamUserNotifs = (await listNotifications({ userId: fx.userId, limit: 20 })).items
      expect(teamUserNotifs.some((n) => n.message === 'Team A Only')).toBe(true)
      expect(teamUserNotifs.some((n) => n.message === 'Selected Only')).toBe(false)

      const otherUserNotifs = (await listNotifications({ userId: fx.otherUserId, limit: 20 })).items
      expect(otherUserNotifs.some((n) => n.message === 'Team A Only')).toBe(false)
      expect(otherUserNotifs.some((n) => n.message === 'Selected Only')).toBe(true)

      // Manage list includes audience_label
      const managed = await listManagedAnnouncements({
        actorId: fx.saId,
        actorRole: 'super_admin',
        page: 1,
        pageSize: 20,
        scope: 'all'
      })
      expect(managed.items.find((i) => i.id === teamAnn.announcement.id)?.audience_label).toBe(
        'My team'
      )
      expect(managed.items.find((i) => i.id === usersAnn.announcement.id)?.audience_label).toBe(
        'Selected users'
      )
    } finally {
      await fx.cleanup()
    }
  })

  it('search: matches title/body case-insensitively, escapes %_\\, enforces visibility, paginates with total, and keeps unread count intact', async () => {
    const fx = await setupUsersFixture()
    try {
      const { createAnnouncement, getAnnouncementUnreadCount, listVisibleAnnouncements } =
        await import('../src/services/announcementService.js')

      await createAnnouncement({
        actorId: fx.saId,
        actorRole: 'super_admin',
        title: '50%_Holiday Rule',
        body: 'Visible to everyone',
        audience_type: 'all'
      })
      await createAnnouncement({
        actorId: fx.saId,
        actorRole: 'super_admin',
        title: 'Q4 Update',
        body: 'See 50%_Holiday details inside',
        audience_type: 'all'
      })
      await createAnnouncement({
        actorId: fx.saId,
        actorRole: 'super_admin',
        title: '50XHoliday False Match',
        body: 'Should not match escaped wildcards',
        audience_type: 'all'
      })
      await createAnnouncement({
        actorId: fx.adminAId,
        actorRole: 'admin',
        title: '50%_Holiday Team Secret',
        body: 'Only for team',
        audience_type: 'my_team'
      })

      const totalUnreadForOther = (await getAnnouncementUnreadCount(fx.otherUserId)).unread_count
      expect(totalUnreadForOther).toBeGreaterThanOrEqual(3)

      // otherUserId cannot see adminA's my_team announcement even when searching
      const page1 = await listVisibleAnnouncements({
        viewerId: fx.otherUserId,
        page: 1,
        pageSize: 1,
        search: '  50%_holiday  '
      })
      expect(page1.total).toBe(2)
      expect(page1.items).toHaveLength(1)
      expect(page1.items[0].title).toBe('Q4 Update')

      const page2 = await listVisibleAnnouncements({
        viewerId: fx.otherUserId,
        page: 2,
        pageSize: 1,
        search: '50%_holiday'
      })
      expect(page2.total).toBe(2)
      expect(page2.items).toHaveLength(1)
      expect(page2.items[0].title).toBe('50%_Holiday Rule')

      // Team member sees all 3 matching announcements (2 all + 1 my_team)
      const teamSearch = await listVisibleAnnouncements({
        viewerId: fx.userId,
        page: 1,
        pageSize: 10,
        search: '50%_holiday'
      })
      expect(teamSearch.total).toBe(3)
      expect((await getAnnouncementUnreadCount(fx.otherUserId)).unread_count).toBe(
        totalUnreadForOther
      )
    } finally {
      await fx.cleanup()
    }
  })
})
