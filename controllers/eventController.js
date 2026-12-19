const mongoose = require('mongoose');
const Event = require('../models/Event');
const Session = require('../models/Session');
const Pack = require('../models/Pack');
const User = require('../models/User');
const Profile = require('../models/Profile');
const SavedEvent = require('../models/SavedEvent');
const Follow = require('../models/Follow');
const Favorite = require('../models/Favorite');
const Notification = require('../models/Notification');
const Registration = require('../models/Registration');
const CancelledReservation = require('../models/CancelledReservation');
const { deleteUploadedFile } = require('../utils/fileUtils');
const { geocodeLocation } = require('../utils/geocode');
const { DIRECT_PAYMENT_HOLD_MS, WAITLIST_PAYMENT_HOLD_MS } = require('../utils/paymentHoldConfig');

const escapeRegex = (str) => str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Discovery notifications follow Favoritos, not Follows - following someone
// doesn't mean wanting every one of their updates (see Favorite model).
const notifyFavoritesOfNewEvent = async (event) => {
  if (event.visibility !== 'public') return;

  const [favorites, owner] = await Promise.all([
    Favorite.find({ favoriteUserId: event.ownerUserId }),
    User.findById(event.ownerUserId),
  ]);
  if (!owner || favorites.length === 0) return;

  await Notification.createMany(
    favorites.map((favorite) => ({
      userId: favorite.userId,
      type: 'followed_user_new_event',
      message: `${owner.username} ha publicado un nuevo evento: ${event.title}`,
      relatedUserId: event.ownerUserId,
      relatedEventId: event._id,
    }))
  );
};

// Notifies everyone with an active registration that the event was
// cancelled/deleted, including a snapshot of the organizer's phone number
// (as of right now) so the attendee can reach out - relevant even if the
// event is about to be deleted or the organizer later changes their number.
const notifyEventCancelled = async (event, userIds, { linkEvent = false } = {}) => {
  if (userIds.length === 0) return;
  const owner = await User.findById(event.ownerUserId);
  await Notification.createMany(
    userIds.map((userId) => ({
      userId,
      type: 'event_cancelled',
      message: `El evento "${event.title}" ha sido cancelado`,
      relatedEventId: linkEvent ? event._id : null,
      organizerPhone: owner?.phone || null,
    }))
  );
};

const createEvent = async (req, res) => {
  const coverImageFile = req.files?.coverImage?.[0];
  const coverVideoFile = req.files?.coverVideo?.[0];
  const termsPdfFile = req.files?.termsPdf?.[0];

  const {
    title,
    description,
    city,
    country,
    reservationEnabled,
    requiresPhoneNumber,
    status,
    eventType,
    customEventType,
  } = req.body;
  const style = JSON.parse(req.body.style || '[]');
  // A draft only needs a title - everything else can be filled in later.
  const isDraft = (status || 'draft') === 'draft';

  if (!isDraft && !coverImageFile && !coverVideoFile) {
    return res.status(400).json({ message: 'La portada del evento es requerida' });
  }

  if (!isDraft && eventType === 'other' && !(customEventType || '').trim()) {
    if (coverImageFile) deleteUploadedFile(`/uploads/${coverImageFile.filename}`);
    if (coverVideoFile) deleteUploadedFile(`/uploads/${coverVideoFile.filename}`);
    if (termsPdfFile) deleteUploadedFile(`/uploads/${termsPdfFile.filename}`);
    return res.status(400).json({ message: 'Indica de qué tipo de evento se trata' });
  }

  const coverImageUrl = coverImageFile ? `/uploads/${coverImageFile.filename}` : null;
  const coverVideoUrl = coverVideoFile ? `/uploads/${coverVideoFile.filename}` : null;
  const termsUrl = termsPdfFile ? `/uploads/${termsPdfFile.filename}` : null;

  const location = await geocodeLocation(city, country);

  let event;
  try {
    event = await Event.create({
      ownerUserId: req.userId,
      title,
      description: description || '',
      style,
      eventType: eventType || undefined,
      customEventType: eventType === 'other' ? (customEventType || '').trim() : null,
      city: city || '',
      country: country || '',
      location,
      reservationEnabled: reservationEnabled === 'true' || reservationEnabled === true,
      requiresPhoneNumber: requiresPhoneNumber === 'true' || requiresPhoneNumber === true,
      coverImageUrl,
      coverVideoUrl,
      termsUrl,
      status: status || 'draft',
      publishedAt: status === 'published' ? new Date() : null,
    });
  } catch (err) {
    if (coverImageUrl) deleteUploadedFile(coverImageUrl);
    if (coverVideoUrl) deleteUploadedFile(coverVideoUrl);
    if (termsUrl) deleteUploadedFile(termsUrl);
    if (err.name === 'ValidationError') {
      const message = Object.values(err.errors).map((e) => e.message).join(', ');
      return res.status(400).json({ message });
    }
    throw err;
  }

  if (event.status === 'published') await notifyFavoritesOfNewEvent(event);

  return res.status(201).json({ event: event.toJSON() });
};

const updateEvent = async (req, res) => {
  const { eventId } = req.params;
  const coverImageFile = req.files?.coverImage?.[0];
  const coverVideoFile = req.files?.coverVideo?.[0];
  const termsPdfFile = req.files?.termsPdf?.[0];

  const event = await Event.findById(eventId);
  if (!event) return res.status(404).json({ message: 'Evento no encontrado' });
  if (event.ownerUserId.toString() !== req.userId) {
    if (coverImageFile) deleteUploadedFile(`/uploads/${coverImageFile.filename}`);
    if (coverVideoFile) deleteUploadedFile(`/uploads/${coverVideoFile.filename}`);
    if (termsPdfFile) deleteUploadedFile(`/uploads/${termsPdfFile.filename}`);
    return res.status(403).json({ message: 'No autorizado' });
  }

  const {
    title,
    description,
    city,
    country,
    eventType,
    customEventType,
    locationType,
    visibility,
    reservationEnabled,
    requiresPhoneNumber,
    status,
    removeCoverImage,
    removeCoverVideo,
    removeTermsPdf,
  } = req.body;

  // A draft only needs a title - everything else can be filled in later.
  const isDraft = (status !== undefined ? status : event.status) === 'draft';

  if (!isDraft && eventType === 'other' && !(customEventType || event.customEventType || '').trim()) {
    if (coverImageFile) deleteUploadedFile(`/uploads/${coverImageFile.filename}`);
    if (coverVideoFile) deleteUploadedFile(`/uploads/${coverVideoFile.filename}`);
    if (termsPdfFile) deleteUploadedFile(`/uploads/${termsPdfFile.filename}`);
    return res.status(400).json({ message: 'Indica de qué tipo de evento se trata' });
  }

  const locationChanged =
    (city !== undefined && city !== event.city) || (country !== undefined && country !== event.country);

  if (title !== undefined) event.title = title;
  if (description !== undefined) event.description = description;
  if (city !== undefined) event.city = city;
  if (country !== undefined) event.country = country;
  if (locationChanged) event.location = await geocodeLocation(event.city, event.country);
  if (eventType !== undefined) {
    event.eventType = eventType;
    event.customEventType = eventType === 'other' ? (customEventType || event.customEventType) : null;
  } else if (customEventType !== undefined && event.eventType === 'other') {
    event.customEventType = customEventType;
  }
  if (locationType !== undefined) event.locationType = locationType;
  if (visibility !== undefined) event.visibility = visibility;
  if (reservationEnabled !== undefined) {
    event.reservationEnabled = reservationEnabled === 'true' || reservationEnabled === true;
  }
  if (requiresPhoneNumber !== undefined) {
    event.requiresPhoneNumber = requiresPhoneNumber === 'true' || requiresPhoneNumber === true;
  }
  if (req.body.style !== undefined) event.style = JSON.parse(req.body.style || '[]');
  const isNewlyPublished = status === 'published' && event.status !== 'published';
  const isNewlyCancelled = status === 'cancelled' && event.status !== 'cancelled';
  if (status !== undefined) {
    if (isNewlyPublished) event.publishedAt = new Date();
    event.status = status;
  }

  const previousCoverImageUrl = event.coverImageUrl;
  const previousCoverVideoUrl = event.coverVideoUrl;
  const previousTermsUrl = event.termsUrl;
  if (coverImageFile) {
    event.coverImageUrl = `/uploads/${coverImageFile.filename}`;
  } else if (removeCoverImage === 'true' || removeCoverImage === true) {
    event.coverImageUrl = null;
  }
  if (coverVideoFile) {
    event.coverVideoUrl = `/uploads/${coverVideoFile.filename}`;
  } else if (removeCoverVideo === 'true' || removeCoverVideo === true) {
    event.coverVideoUrl = null;
  }
  if (termsPdfFile) {
    event.termsUrl = `/uploads/${termsPdfFile.filename}`;
  } else if (removeTermsPdf === 'true' || removeTermsPdf === true) {
    event.termsUrl = null;
  }

  try {
    await event.save();
  } catch (err) {
    if (coverImageFile) deleteUploadedFile(`/uploads/${coverImageFile.filename}`);
    if (coverVideoFile) deleteUploadedFile(`/uploads/${coverVideoFile.filename}`);
    if (termsPdfFile) deleteUploadedFile(`/uploads/${termsPdfFile.filename}`);
    if (err.name === 'ValidationError') {
      const message = Object.values(err.errors).map((e) => e.message).join(', ');
      return res.status(400).json({ message });
    }
    throw err;
  }

  if (coverImageFile && previousCoverImageUrl) deleteUploadedFile(previousCoverImageUrl);
  if (coverVideoFile && previousCoverVideoUrl) deleteUploadedFile(previousCoverVideoUrl);
  if (termsPdfFile && previousTermsUrl) deleteUploadedFile(previousTermsUrl);
  if (removeCoverImage === 'true' && previousCoverImageUrl) deleteUploadedFile(previousCoverImageUrl);
  if (removeCoverVideo === 'true' && previousCoverVideoUrl) deleteUploadedFile(previousCoverVideoUrl);
  if (removeTermsPdf === 'true' && previousTermsUrl) deleteUploadedFile(previousTermsUrl);

  if (isNewlyPublished) await notifyFavoritesOfNewEvent(event);
  if (isNewlyCancelled) {
    const affectedRegistrations = await Registration.find({
      eventId: event._id,
      status: { $in: ['confirmed', 'pending', 'awaiting_payment', 'waitlisted'] },
    });
    const affectedUserIds = [...new Set(affectedRegistrations.map((r) => r.userId.toString()))];
    await notifyEventCancelled(event, affectedUserIds, { linkEvent: true });
  }

  return res.status(200).json({ event: event.toJSON() });
};

const deleteEvent = async (req, res) => {
  const { eventId } = req.params;

  const event = await Event.findById(eventId);
  if (!event) return res.status(404).json({ message: 'Evento no encontrado' });
  if (event.ownerUserId.toString() !== req.userId) {
    return res.status(403).json({ message: 'No autorizado' });
  }

  const affectedRegistrations = await Registration.find({
    eventId,
    status: { $in: ['confirmed', 'pending', 'awaiting_payment', 'waitlisted'] },
  });
  const affectedUserIds = [...new Set(affectedRegistrations.map((r) => r.userId.toString()))];

  const [sessions, packs] = await Promise.all([
    Session.find({ eventId }),
    Pack.find({ eventId }),
  ]);
  const sessionById = {};
  for (const s of sessions) sessionById[s.id] = s;
  const packById = {};
  for (const p of packs) packById[p.id] = p;

  // A pack has no date of its own - use the earliest of the sessions it covers.
  const packDate = (pack) => {
    const dates = pack.sessionIds
      .map((id) => sessionById[id.toString()]?.startDatetime)
      .filter(Boolean);
    return dates.length ? new Date(Math.min(...dates.map((d) => d.getTime()))) : null;
  };

  const cancelledLogs = affectedRegistrations
    .map((r) => {
      const targetId = r.targetId.toString();
      const isSession = r.targetType === 'session';
      const target = isSession ? sessionById[targetId] : packById[targetId];
      if (!target) return null;
      return {
        userId: r.userId,
        eventId: event._id,
        eventTitle: event.title,
        eventCoverMediaUrl: event.coverImageUrl || event.coverVideoUrl,
        targetType: r.targetType,
        targetName: target.name,
        sessionDate: isSession ? target.startDatetime : packDate(target),
        cancelledBy: 'event_deleted',
      };
    })
    .filter(Boolean);

  await Session.deleteMany({ eventId });
  await Pack.deleteMany({ eventId });
  await Registration.deleteMany({ eventId });
  await event.deleteOne();
  deleteUploadedFile(event.coverImageUrl);
  deleteUploadedFile(event.coverVideoUrl);
  deleteUploadedFile(event.termsUrl);

  if (cancelledLogs.length > 0) await CancelledReservation.insertMany(cancelledLogs);

  await notifyEventCancelled(event, affectedUserIds);

  return res.status(200).json({ message: 'Evento eliminado' });
};

// Finished once every session has already ended. An event with no sessions
// attached is never considered finished (mirrors Event.isPast on the client).
const isEventFinished = (event) => {
  const sessions = event.sessions || [];
  if (sessions.length === 0) return false;
  const now = Date.now();
  return sessions.every((s) => new Date(s.endDatetime).getTime() < now);
};

const attachSessionsAndPacks = async (events, viewerId) => {
  const eventIds = events.map((e) => e._id);
  const ownerIds = [...new Set(events.map((e) => e.ownerUserId.toString()))];

  const [sessions, packs, owners, ownerProfiles, savedEvents] = await Promise.all([
    Session.find({ eventId: { $in: eventIds } }).sort({ startDatetime: 1 }),
    Pack.find({ eventId: { $in: eventIds } }).sort({ createdAt: 1 }),
    User.find({ _id: { $in: ownerIds } }),
    Profile.find({ userId: { $in: ownerIds } }),
    viewerId
      ? SavedEvent.find({ userId: viewerId, eventId: { $in: eventIds } })
      : Promise.resolve([]),
  ]);

  const sessionIds = sessions.map((s) => s._id);
  const packIds = packs.map((p) => p._id);
  const registrations = await Registration.find({
    targetId: { $in: [...sessionIds, ...packIds] },
  });

  const packById = {};
  for (const pack of packs) packById[pack._id.toString()] = pack;

  const confirmedCountByTarget = {};
  const pendingCountByTarget = {};
  const viewerStatusByTarget = {};
  const viewerSelectedSessionsByTarget = {};
  const viewerHasPaidByTarget = {};
  const viewerPaymentDeadlineByTarget = {};
  for (const reg of registrations) {
    const key = reg.targetId.toString();
    // Only packs ever reach 'pending' (manual-approval sessions don't
    // exist), so this is effectively a pack-only count - lets the organizer
    // spot packs with requests awaiting their review.
    if (reg.status === 'pending') {
      pendingCountByTarget[key] = (pendingCountByTarget[key] || 0) + 1;
    }
    // A payment hold or a pending approval request blocks its spot just
    // like confirmed does (first come, first held - see OCCUPYING_STATUSES
    // in registrationController) - this count feeds both the "X/Y" capacity
    // badge and the frontend's isFull gating, so it must match what the
    // backend actually enforces, or "Reservar" would stay enabled for a
    // spot the backend will reject.
    if (reg.status === 'confirmed' || reg.status === 'awaiting_payment' || reg.status === 'pending') {
      confirmedCountByTarget[key] = (confirmedCountByTarget[key] || 0) + 1;
      // A confirmed (or still-pending/paying) pack registration also
      // occupies a spot in whichever sessions it covers (all of them for a
      // fixed pack, the chosen ones for a customizable pack), so those
      // sessions' counts must reflect it.
      if (reg.targetType === 'pack') {
        const pack = packById[key];
        if (pack) {
          const coveredSessionIds = pack.packType === 'fixed'
            ? pack.sessionIds.map((id) => id.toString())
            : (reg.selectedSessionIds || []).map((id) => id.toString());
          for (const sid of coveredSessionIds) {
            confirmedCountByTarget[sid] = (confirmedCountByTarget[sid] || 0) + 1;
          }
        }
      }
    }
    if (viewerId && reg.userId.toString() === viewerId) {
      viewerStatusByTarget[key] = reg.status;
      viewerSelectedSessionsByTarget[key] = (reg.selectedSessionIds || []).map((id) => id.toString());
      viewerHasPaidByTarget[key] = reg.hasPaid;
      if (reg.status === 'awaiting_payment' && reg.awaitingPaymentSince) {
        const holdMs = reg.isWaitlistOffer ? WAITLIST_PAYMENT_HOLD_MS : DIRECT_PAYMENT_HOLD_MS;
        viewerPaymentDeadlineByTarget[key] = new Date(reg.awaitingPaymentSince.getTime() + holdMs);
      }
    }
  }

  const attachRegistrationInfo = (json) => {
    json.confirmedCount = confirmedCountByTarget[json.id] || 0;
    json.pendingRequestsCount = pendingCountByTarget[json.id] || 0;
    json.isSignedUp = viewerStatusByTarget[json.id] === 'confirmed';
    json.isWaitlisted = viewerStatusByTarget[json.id] === 'waitlisted';
    json.isPending = viewerStatusByTarget[json.id] === 'pending';
    json.isAwaitingPayment = viewerStatusByTarget[json.id] === 'awaiting_payment';
    json.mySelectedSessionIds = viewerSelectedSessionsByTarget[json.id] || [];
    json.myHasPaid = viewerHasPaidByTarget[json.id] || false;
    json.myPaymentDeadline = viewerPaymentDeadlineByTarget[json.id] || null;
    return json;
  };

  const sessionsByEvent = {};
  for (const session of sessions) {
    const key = session.eventId.toString();
    if (!sessionsByEvent[key]) sessionsByEvent[key] = [];
    sessionsByEvent[key].push(attachRegistrationInfo(session.toJSON()));
  }

  const packsByEvent = {};
  for (const pack of packs) {
    const key = pack.eventId.toString();
    if (!packsByEvent[key]) packsByEvent[key] = [];
    packsByEvent[key].push(attachRegistrationInfo(pack.toJSON()));
  }

  const usernameByOwner = {};
  for (const owner of owners) usernameByOwner[owner.id] = owner.username;

  const displayNameByOwner = {};
  for (const profile of ownerProfiles) displayNameByOwner[profile.userId] = profile.displayName;

  // Whichever of the creator's contact methods they've chosen to show
  // (Settings > Métodos de contacto) - surfaced on their events' cards so
  // attendees can reach out without the creator re-entering it per event.
  const userByOwner = {};
  for (const owner of owners) userByOwner[owner.id] = owner;
  const profileByOwner = {};
  for (const profile of ownerProfiles) profileByOwner[profile.userId] = profile;

  const creatorContactByOwner = {};
  for (const ownerId of ownerIds) {
    const user = userByOwner[ownerId];
    const profile = profileByOwner[ownerId];
    if (!user || !profile) continue;
    const cm = profile.contactMethods || {};
    const contact = {};
    if (cm.phone && user.phone) contact.phone = user.phone;
    if (cm.email) contact.email = user.email;
    if (cm.social?.enabled && cm.social.platform) {
      const value = profile.socialLinks?.[cm.social.platform];
      if (value) contact.social = { platform: cm.social.platform, value };
    }
    creatorContactByOwner[ownerId] = Object.keys(contact).length > 0 ? contact : null;
  }

  const savedEventIds = new Set(savedEvents.map((s) => s.eventId.toString()));

  return events.map((event) => {
    const eventJson = event.toJSON();
    eventJson.sessions = sessionsByEvent[event.id] || [];
    eventJson.packs = packsByEvent[event.id] || [];
    eventJson.ownerUsername = usernameByOwner[event.ownerUserId.toString()] || '';
    eventJson.ownerDisplayName = displayNameByOwner[event.ownerUserId.toString()] || '';
    eventJson.creatorContact = creatorContactByOwner[event.ownerUserId.toString()] || null;
    eventJson.isSaved = savedEventIds.has(event.id);
    return eventJson;
  });
};

const getMyEvents = async (req, res) => {
  const events = await Event.find({ ownerUserId: req.userId }).sort({ createdAt: -1 });
  const result = await attachSessionsAndPacks(events, req.userId);
  return res.json({ events: result });
};

// Single-event lookup by id - used for deep-linking (e.g. a notification
// tap) where only the id is known, not the full Event object.
const getEvent = async (req, res) => {
  const { eventId } = req.params;
  if (!mongoose.Types.ObjectId.isValid(eventId)) {
    return res.status(404).json({ message: 'Evento no encontrado' });
  }

  const event = await Event.findById(eventId);
  if (!event) return res.status(404).json({ message: 'Evento no encontrado' });

  const [result] = await attachSessionsAndPacks([event], req.userId);
  return res.json({ event: result });
};

const getPublicEvents = async (req, res) => {
  const { title, city, style, username, userId, dateFrom, dateTo, maxPrice, eventType, savedOnly } =
    req.query;

  const filter = { visibility: 'public', status: 'published' };
  if (savedOnly === 'true') {
    const saved = await SavedEvent.find({ userId: req.userId });
    if (saved.length === 0) return res.json({ events: [] });
    filter._id = { $in: saved.map((s) => s.eventId) };
  }
  if (title) filter.title = { $regex: escapeRegex(title), $options: 'i' };
  if (city) {
    // Comma-separated, not whitespace-split like style/eventType - city
    // names can be multiple words (e.g. "Palma de Mallorca").
    const cities = city
      .split(',')
      .map((c) => c.trim())
      .filter(Boolean);
    if (cities.length > 0) {
      filter.city = { $in: cities.map((c) => new RegExp(escapeRegex(c), 'i')) };
    }
  }
  if (eventType) {
    const eventTypes = eventType
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);
    if (eventTypes.length > 0) filter.eventType = { $in: eventTypes };
  }
  if (style) {
    const styleTokens = style
      .split(/[,#\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (styleTokens.length > 0) {
      filter.style = { $in: styleTokens.map((s) => new RegExp(`^${escapeRegex(s)}$`, 'i')) };
    }
  }
  if (userId) {
    if (!mongoose.Types.ObjectId.isValid(userId)) return res.json({ events: [] });
    filter.ownerUserId = userId;
  } else if (username) {
    const owners = await User.find({
      username: { $regex: escapeRegex(username), $options: 'i' },
    });
    if (owners.length === 0) return res.json({ events: [] });
    filter.ownerUserId = { $in: owners.map((o) => o._id) };
  }

  const events = await Event.find(filter).sort({ createdAt: -1 });
  let result = await attachSessionsAndPacks(events, req.userId);
  result = result.filter((e) => !isEventFinished(e));

  if (dateFrom || dateTo) {
    const fromDate = dateFrom ? new Date(dateFrom) : null;
    const toDate = dateTo ? new Date(dateTo) : null;
    result = result.filter((e) =>
      e.sessions.some((s) => {
        const start = new Date(s.startDatetime);
        if (fromDate && !Number.isNaN(fromDate.getTime()) && start < fromDate) return false;
        if (toDate && !Number.isNaN(toDate.getTime()) && start > toDate) return false;
        return true;
      })
    );
  }

  if (maxPrice !== undefined) {
    const priceLimit = Number(maxPrice);
    if (!Number.isNaN(priceLimit)) {
      result = result.filter((e) => e.packs.some((p) => p.price <= priceLimit));
    }
  }

  return res.json({ events: result });
};

const saveEvent = async (req, res) => {
  const { eventId } = req.params;

  const event = await Event.findById(eventId);
  if (!event) return res.status(404).json({ message: 'Evento no encontrado' });

  await SavedEvent.updateOne(
    { userId: req.userId, eventId },
    { $setOnInsert: { userId: req.userId, eventId } },
    { upsert: true }
  );

  return res.status(200).json({ isSaved: true });
};

const unsaveEvent = async (req, res) => {
  const { eventId } = req.params;

  await SavedEvent.deleteOne({ userId: req.userId, eventId });

  return res.status(200).json({ isSaved: false });
};

module.exports = {
  createEvent,
  updateEvent,
  deleteEvent,
  getMyEvents,
  getEvent,
  getPublicEvents,
  saveEvent,
  unsaveEvent,
  attachSessionsAndPacks,
  isEventFinished,
};
