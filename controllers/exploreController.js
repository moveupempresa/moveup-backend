const mongoose = require('mongoose');
const Event = require('../models/Event');
const Profile = require('../models/Profile');
const User = require('../models/User');
const Follow = require('../models/Follow');
const Favorite = require('../models/Favorite');
const SavedEvent = require('../models/SavedEvent');
const Registration = require('../models/Registration');
const { attachSessionsAndPacks, isEventFinished } = require('./eventController');
const { haversineKm } = require('../utils/geo');

const NEAR_RADIUS_KM = 200;
const POPULAR_CAPACITY_RATIO = 0.5;
const POPULAR_DISTINCT_USERS = 5;
const SECTION_LIMIT = 10;
const TOP_STYLE_COUNT = 3;
const CANDIDATE_POOL_SIZE = 300;
const POPULAR_PROFILES_CANDIDATE_POOL = SECTION_LIMIT * 5;

const distanceKm = (viewerLocation, event) =>
  viewerLocation && event.location ? haversineKm(viewerLocation, event.location) : null;

const maxCapacityRatio = (event) => {
  const ratios = (event.sessions || [])
    .filter((s) => !s.isUnlimitedCapacity && s.capacity)
    .map((s) => s.confirmedCount / s.capacity);
  return ratios.length ? Math.max(...ratios) : 0;
};

// Soonest still-upcoming session, or Infinity if the event has none left -
// used to push events with no future sessions to the back of a listing.
const nextSessionTime = (event) => {
  const now = Date.now();
  const future = (event.sessions || [])
    .map((s) => new Date(s.startDatetime).getTime())
    .filter((t) => t >= now);
  return future.length ? Math.min(...future) : Infinity;
};

const publishedTime = (event) => new Date(event.publishedAt || event.createdAt).getTime();

const getExploreSections = async (req, res) => {
  const viewerId = req.userId;

  const [viewer, viewerProfile, savedEvents, myRegistrations, favoriteRelations, baseEvents] =
    await Promise.all([
      User.findById(viewerId),
      Profile.findOne({ userId: viewerId }),
      SavedEvent.find({ userId: viewerId }),
      Registration.find({ userId: viewerId, status: 'confirmed' }),
      Favorite.find({ userId: viewerId }),
      Event.find({ visibility: 'public', status: 'published', ownerUserId: { $ne: viewerId } })
        .sort({ createdAt: -1 })
        .limit(CANDIDATE_POOL_SIZE),
    ]);

  const eventIds = baseEvents.map((e) => e._id);
  const [enrichedEventsAll, confirmedRegs, followingDocs] = await Promise.all([
    attachSessionsAndPacks(baseEvents, viewerId),
    Registration.find({ eventId: { $in: eventIds }, status: 'confirmed' }),
    Follow.find({ followerId: viewerId }),
  ]);
  const enrichedEvents = enrichedEventsAll.filter((e) => !isEventFinished(e));
  const followingIds = new Set(followingDocs.map((f) => f.followingId.toString()));

  const distinctUsersByEvent = {};
  for (const reg of confirmedRegs) {
    const key = reg.eventId.toString();
    (distinctUsersByEvent[key] ??= new Set()).add(reg.userId.toString());
  }

  const affinityEventIds = [
    ...new Set([
      ...savedEvents.map((s) => s.eventId.toString()),
      ...myRegistrations.map((r) => r.eventId.toString()),
    ]),
  ];
  const affinityEvents = affinityEventIds.length
    ? await Event.find({ _id: { $in: affinityEventIds } })
    : [];
  const affinityOwnerIds = new Set(affinityEvents.map((e) => e.ownerUserId.toString()));
  const styleCounts = {};
  for (const event of affinityEvents) {
    for (const style of event.style) styleCounts[style] = (styleCounts[style] || 0) + 1;
  }
  const topStyles = Object.entries(styleCounts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, TOP_STYLE_COUNT)
    .map(([style]) => style);
  // "Para ti" counts both inferred interest (styles of saved/booked events)
  // and the styles the viewer explicitly picked as favorites at signup/in
  // Ajustes - either one makes an event relevant.
  const interestStyles = new Set([...topStyles, ...(viewer?.favoriteStyles || [])]);

  const viewerLocation = viewerProfile?.location || null;
  const viewerCity = (viewerProfile?.city || '').trim().toLowerCase();

  const isPopular = (event) => {
    const ratio = maxCapacityRatio(event);
    const distinct = distinctUsersByEvent[event.id]?.size || 0;
    return ratio >= POPULAR_CAPACITY_RATIO || distinct >= POPULAR_DISTINCT_USERS;
  };

  // 1. Para ti - personalized, city-agnostic. "Lo más nuevo" and "Eventos
  // populares" no longer have their own sections - they're now just two of
  // this ranking's five tie-break keys, in the priority order given by the
  // product spec: style match, publish recency, user interactions (saved/
  // booked events and followed profiles), geographic proximity, popularity.
  const forYou = enrichedEvents
    .map((event) => ({
      event,
      styleMatch: event.style.some((s) => interestStyles.has(s)),
      publishedAt: publishedTime(event),
      interactionMatch: followingIds.has(event.ownerUserId) || affinityOwnerIds.has(event.ownerUserId),
      nearMatch:
        distanceKm(viewerLocation, event) !== null && distanceKm(viewerLocation, event) <= NEAR_RADIUS_KM,
      popular: isPopular(event),
    }))
    .sort(
      (a, b) =>
        (b.styleMatch - a.styleMatch) ||
        (b.publishedAt - a.publishedAt) ||
        (b.interactionMatch - a.interactionMatch) ||
        (b.nearMatch - a.nearMatch) ||
        (b.popular - a.popular)
    )
    .slice(0, SECTION_LIMIT)
    .map((x) => x.event);

  // 2. Tus favoritos - every active event published by a profile the viewer
  // marked as favorite, newest publication first. Not drawn from the capped
  // candidate pool above - this is a small, explicit relationship, so "all
  // of their active events" is queried directly instead of risking missing
  // one that fell outside the pool's most-recent-300 cutoff.
  const favoriteOwnerIds = favoriteRelations.map((f) => f.favoriteUserId);
  const favoriteEventDocs = favoriteOwnerIds.length
    ? await Event.find({
        ownerUserId: { $in: favoriteOwnerIds },
        visibility: 'public',
        status: 'published',
      })
    : [];
  const enrichedFavoriteEvents = await attachSessionsAndPacks(favoriteEventDocs, viewerId);
  const favorites = enrichedFavoriteEvents
    .filter((event) => !isEventFinished(event))
    .sort((a, b) => publishedTime(b) - publishedTime(a))
    .slice(0, SECTION_LIMIT);

  // 3. Cerca de ti - an exact match on the viewer's own city (not a
  // proximity radius), open to any style so the viewer can discover ones
  // outside their usual preferences.
  const nearYou = viewerCity
    ? enrichedEvents
        .filter((event) => (event.city || '').trim().toLowerCase() === viewerCity)
        .map((event) => ({
          event,
          styleMatch: event.style.some((s) => interestStyles.has(s)),
        }))
        .sort((a, b) => (b.styleMatch - a.styleMatch) || nextSessionTime(a.event) - nextSessionTime(b.event))
        .slice(0, SECTION_LIMIT)
        .map((x) => x.event)
    : [];

  // 4. Castings y audiciones - no city filter or priority at all. Grouped by
  // style relevance (matches the viewer's preferences, then unspecified
  // style, then everything else), newest publication first within each
  // group.
  const castings = enrichedEvents
    .filter((event) => event.eventType === 'casting')
    .map((event) => {
      const hasStyle = (event.style || []).length > 0;
      const styleMatch = hasStyle && event.style.some((s) => interestStyles.has(s));
      const group = styleMatch ? 0 : !hasStyle ? 1 : 2;
      return { event, group, publishedAt: publishedTime(event) };
    })
    .sort((a, b) => a.group - b.group || b.publishedAt - a.publishedAt)
    .slice(0, SECTION_LIMIT)
    .map((x) => x.event);

  const popularProfiles = await getPopularProfiles(viewerId, interestStyles);

  return res.json({
    nearYou,
    favorites,
    forYou,
    castings,
    popularProfiles,
    viewerHasCity: Boolean(viewerCity),
  });
};

// 5. Perfiles populares - ranked by style relevance first (if the viewer has
// any style preference at all - otherwise that key is skipped and it's
// follower count alone), then follower count. Only ever surfaces people the
// viewer doesn't already follow, since this section is about discovery.
const getPopularProfiles = async (viewerId, interestStyles) => {
  const followCounts = await Follow.aggregate([
    { $match: { followingId: { $ne: new mongoose.Types.ObjectId(viewerId) } } },
    { $group: { _id: '$followingId', count: { $sum: 1 } } },
    { $sort: { count: -1 } },
    { $limit: POPULAR_PROFILES_CANDIDATE_POOL },
  ]);
  if (followCounts.length === 0) return [];

  const candidateUserIds = followCounts.map((f) => f._id);
  const [users, profiles, viewerFollowing, ownedEvents] = await Promise.all([
    User.find({ _id: { $in: candidateUserIds } }),
    Profile.find({ userId: { $in: candidateUserIds } }),
    Follow.find({ followerId: viewerId, followingId: { $in: candidateUserIds } }),
    Event.find({ ownerUserId: { $in: candidateUserIds }, visibility: 'public', status: 'published' }),
  ]);

  const followingSet = new Set(viewerFollowing.map((f) => f.followingId.toString()));
  const candidateIds = candidateUserIds.map((id) => id.toString()).filter((id) => !followingSet.has(id));

  const usernameByUser = {};
  for (const u of users) usernameByUser[u.id] = u.username;
  const profileByUser = {};
  for (const p of profiles) profileByUser[p.userId.toString()] = p.toJSON();
  const countByUser = {};
  for (const f of followCounts) countByUser[f._id.toString()] = f.count;
  const stylesByUser = {};
  for (const event of ownedEvents) {
    const key = event.ownerUserId.toString();
    const styles = (stylesByUser[key] ??= new Set());
    for (const style of event.style) styles.add(style);
  }

  return candidateIds
    .filter((id) => profileByUser[id])
    .map((id) => ({
      id,
      styleMatch:
        interestStyles.size > 0 && [...(stylesByUser[id] || [])].some((s) => interestStyles.has(s)),
      followersCount: countByUser[id] || 0,
    }))
    .sort((a, b) => (b.styleMatch - a.styleMatch) || b.followersCount - a.followersCount)
    .slice(0, SECTION_LIMIT)
    .map(({ id, followersCount }) => ({
      userId: id,
      username: usernameByUser[id] || '',
      displayName: profileByUser[id].displayName,
      profileImage: profileByUser[id].profileImage,
      city: profileByUser[id].city,
      country: profileByUser[id].country,
      followersCount,
      isFollowing: false,
    }));
};

module.exports = { getExploreSections };
