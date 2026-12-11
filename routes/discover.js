const express = require('express');
const { getAllUsers, getUserCount, getAllChannels, getUserById, isBlockedEitherWay } = require('../db/firebase');
const cacheStore = require('../db/cacheStore');
const { requireAuth } = require('../middleware/auth');

const router = express.Router();
router.use(requireAuth);

router.get('/users', async (req, res) => {
  try {
    const search = String(req.query.search || '').trim();
    const uid = String(req.user.id);
    const [users, totalUsers, me] = await Promise.all([
      getAllUsers(search, 100),
      getUserCount(),
      getUserById(uid)
    ]);
    const myFriends = new Set((me?.friends || []).map(String));
    const allReqs = cacheStore.getAllFriendRequests();
    const incomingMap = new Map();
    const outgoingMap = new Map();
    for (const r of allReqs) {
      if (r.status !== 'pending') continue;
      if (String(r.recipient_id) === uid) incomingMap.set(String(r.sender_id), r.id);
      if (String(r.sender_id) === uid) outgoingMap.set(String(r.recipient_id), r.id);
    }

    const dmPartnerIds = new Set();
    for (const c of cacheStore.getAllConversations()) {
      if (c && c.type === 'dm' && Array.isArray(c.member_ids)) {
        const members = c.member_ids.map(String);
        if (members.includes(uid)) {
          for (const m of members) {
            if (m !== uid) dmPartnerIds.add(m);
          }
        }
      }
    }

    const mapped = [];
    for (const user of users) {
      const tid = String(user.id);
      if (tid === uid || user.is_banned || user.is_system) continue;
      if (isBlockedEitherWay(me, user)) continue;
      const isFriend = myFriends.has(tid) && (user.friends || []).map(String).includes(uid);
      const incomingId = incomingMap.get(tid) || null;
      const outgoingId = outgoingMap.get(tid) || null;
      let friendshipStatus = 'none';
      if (isFriend) friendshipStatus = 'friends';
      else if (incomingId) friendshipStatus = 'incoming_pending';
      else if (outgoingId) friendshipStatus = 'outgoing_pending';

      const hasExistingDm = !isFriend && dmPartnerIds.has(tid);
      const whoCanMessage = user.privacy_settings?.whoCanMessage || 'everyone';
      const canMessageDirectly = isFriend || hasExistingDm;
      const requiresMessageRequest = !canMessageDirectly && whoCanMessage === 'everyone';

      mapped.push({
        id: user.id,
        novaId: user.nova_id,
        displayName: user.display_name || 'DARK CHAT User',
        bio: user.bio || '',
        avatarColor: user.avatar_color || '#18181a',
        avatarUrl: user.avatar_url || null,
        isVerified: Boolean(user.is_verified),
        lastSeen: user.last_seen || null,
        isFriend,
        friendshipStatus,
        friendRequestId: incomingId || outgoingId || null,
        incomingRequestId: incomingId,
        outgoingRequestId: outgoingId,
        canMessageDirectly,
        requiresMessageRequest
      });
    }

    res.json({ totalUsers, users: mapped });
  } catch (err) {
    console.error('Discover users error:', err);
    res.status(500).json({ error: 'Failed to load Discover users' });
  }
});

// GET /api/discover/channels - public channels the current user has not joined yet
router.get('/channels', async (req, res) => {
  try {
    const search = String(req.query.search || '').trim();
    const channels = await getAllChannels(search);
    const notFollowing = channels
      .filter((channel) => !(channel.member_ids || []).map(String).includes(String(req.user.id)))
      .map((channel) => ({
        id: channel.id,
        name: channel.name || 'Channel',
        description: channel.description || '',
        avatarUrl: channel.avatar_url || null,
        avatarColor: channel.avatar_color || '#18181a',
        isVerified: Boolean(channel.is_verified),
        memberCount: (channel.member_ids || []).length,
        inviteCode: channel.invite_code || null
      }))
      .sort((a, b) => b.memberCount - a.memberCount);
    res.json({ channels: notFollowing });
  } catch (err) {
    console.error('Discover channels error:', err);
    res.status(500).json({ error: 'Failed to load channel discovery' });
  }
});

module.exports = router;
