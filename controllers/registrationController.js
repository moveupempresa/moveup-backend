const Event = require('../models/Event');
const Session = require('../models/Session');
const Pack = require('../models/Pack');
const Registration = require('../models/Registration');
const Notification = require('../models/Notification');
const User = require('../models/User');
const Profile = require('../models/Profile');
const SavedEvent = require('../models/SavedEvent');
const CancelledReservation = require('../models/CancelledReservation');
const { attachSessionsAndPacks } = require('./eventController');
const { deleteUploadedFile } = require('../utils/fileUtils');
const { DIRECT_PAYMENT_HOLD_MS, WAITLIST_PAYMENT_HOLD_MS } = require('../utils/paymentHoldConfig');

// online/bizum/bank_transfer are "pago por la app": the spot sits at
// awaiting_payment until the payer uploads a screenshot as proof (see
// uploadPaymentProof), which is what actually confirms it - none of them
// have a gateway this app can verify against directly. Efectivo is the
// only type that still confirms the spot immediately with no payment gate.
const SELF_PAY_TYPES = ['online', 'bizum', 'bank_transfer'];

// A payment hold or a pending approval request blocks its spot just like a
// confirmed one - first come, first held: whoever asked first (or is still
// paying) keeps the spot reserved while that's being decided, so nobody
// else can take it out from under them. Occupancy/capacity math must count
// all three.
const OCCUPYING_STATUSES = ['confirmed', 'awaiting_payment', 'pending'];

// Notifies everyone who bookmarked this event (Descubrimiento > Eventos
// guardados), excluding anyone already notified through another channel.
const notifySavedEventWatchers = async (eventId, type, message, excludeUserIds = []) => {
  const excluded = new Set(excludeUserIds.map(String));
  const saves = await SavedEvent.find({ eventId });
  const recipients = saves.filter((s) => !excluded.has(s.userId.toString()));
  if (recipients.length === 0) return;

  await Notification.createMany(
    recipients.map((s) => ({
      userId: s.userId,
      type,
      message,
      relatedEventId: eventId,
    }))
  );
};

const TARGET_CONFIG = {
  session: {
    Model: Session,
    paramName: 'sessionId',
    label: (target) => `la sesión "${target.name}"`,
  },
  pack: {
    Model: Pack,
    paramName: 'packId',
    label: (target) => `el pack "${target.name}"`,
  },
};

const countConfirmed = (targetType, targetId) =>
  Registration.countDocuments({ targetType, targetId, status: 'confirmed' });

// Past once every session the pack covers has already ended - same
// convention as isTargetPast below, for the one pack-only endpoint
// (uploadPaymentProof) that lives outside the session/pack handler factory.
const isPackPast = async (pack) => {
  const sessions = await Session.find({ _id: { $in: pack.sessionIds } });
  if (sessions.length === 0) return false;
  const now = new Date();
  return sessions.every((s) => s.endDatetime < now);
};

// A session's attendees also include people who joined it through a pack:
// everyone in a fixed pack that includes this session, or whoever picked
// this session in a customizable pack. `status` optionally narrows which
// registrations count (e.g. 'confirmed' for capacity math) - omitted, every
// status is included, for displaying the full registrant list.
const findPackRegistrationsForSession = async (eventId, sessionId, status) => {
  const packs = await Pack.find({ eventId });
  const relevantPacks = packs.filter((p) =>
    p.sessionIds.some((id) => id.toString() === sessionId.toString())
  );
  if (relevantPacks.length === 0) return { registrations: [], packInfoByRegistrationId: {} };

  const packById = {};
  relevantPacks.forEach((p) => {
    packById[p._id.toString()] = p;
  });
  const candidateRegs = await Registration.find({
    targetType: 'pack',
    targetId: { $in: relevantPacks.map((p) => p._id) },
    ...(status ? { status } : {}),
  });
  const registrations = candidateRegs.filter((r) => {
    const pack = packById[r.targetId.toString()];
    return pack.packType === 'fixed' ||
      (r.selectedSessionIds || []).some((id) => id.toString() === sessionId.toString());
  });
  const packInfoByRegistrationId = {};
  registrations.forEach((r) => {
    const pack = packById[r.targetId.toString()];
    packInfoByRegistrationId[r._id.toString()] = {
      name: pack.name,
      packId: pack._id.toString(),
      paymentType: pack.paymentType,
    };
  });
  return { registrations, packInfoByRegistrationId };
};

// True occupancy of a session's capacity: direct confirmed signups plus
// anyone who occupies it indirectly through a confirmed (or still-paying)
// pack (fixed pack covering it, or customizable pack where it was selected).
// excludeRegistrationId lets a registration that already holds its own spot
// (as awaiting_payment) re-check capacity when confirming payment without
// counting itself as "someone else" filling it.
const countSessionOccupancy = async (eventId, sessionId, excludeRegistrationId) => {
  const directCount = await Registration.countDocuments({
    targetType: 'session',
    targetId: sessionId,
    status: { $in: OCCUPYING_STATUSES },
    ...(excludeRegistrationId ? { _id: { $ne: excludeRegistrationId } } : {}),
  });
  const { registrations } = await findPackRegistrationsForSession(eventId, sessionId, {
    $in: OCCUPYING_STATUSES,
  });
  const relevant = excludeRegistrationId
    ? registrations.filter((r) => r._id.toString() !== excludeRegistrationId.toString())
    : registrations;
  return directCount + relevant.length;
};

// A pack has no capacity of its own - it's full if any session relevant to
// this booking (every session, for a fixed pack; only the ones actually
// being selected, for a customizable one) has no room left.
const packSessionsAreFull = async (eventId, sessionIds, excludeRegistrationId) => {
  for (const sessionId of sessionIds) {
    const session = await Session.findById(sessionId);
    if (!session || session.isUnlimitedCapacity || session.capacity == null) continue;
    const occupancy = await countSessionOccupancy(eventId, sessionId, excludeRegistrationId);
    if (occupancy >= session.capacity) return true;
  }
  return false;
};

// A pack's relevant sessions for capacity purposes: every session it
// covers for a fixed pack, or just whichever ones this particular
// registration asked for on a customizable one.
const relevantSessionIdsForPackRegistration = (pack, registration) =>
  pack.packType === 'fixed'
    ? pack.sessionIds.map((id) => id.toString())
    : (registration.selectedSessionIds || []).map((id) => id.toString());

// Packs have no capacity of their own - freeing a spot in one of their
// sessions means re-checking every pack (not just the one that was just
// cancelled) that also needs that session. Candidates are promoted in the
// order they joined the waitlist, but only those who now have room in
// EVERY session their pack needs - a pack needing several sessions can
// still lose this spot to one that only needed this one, if it's still
// blocked on another of its sessions.
const promoteWaitlistForSession = async (eventId, sessionId) => {
  const session = await Session.findById(sessionId);
  if (!session || session.isUnlimitedCapacity || session.capacity == null) return;
  // A spot only gets handed to the next person in line if the session
  // hasn't started yet - no point offering (or auto-confirming) a seat in
  // something already underway.
  if (session.startDatetime <= new Date()) return;

  const packs = await Pack.find({ eventId, sessionIds: sessionId });
  if (packs.length === 0) return;
  const packById = {};
  packs.forEach((p) => {
    packById[p._id.toString()] = p;
  });

  const event = await Event.findById(eventId);
  if (!event) return;

  const candidates = await Registration.find({
    targetType: 'pack',
    targetId: { $in: packs.map((p) => p._id) },
    status: 'waitlisted',
  }).sort({ createdAt: 1 });

  // Each call here represents exactly one newly-freed spot in this session,
  // so at most one candidate gets it - pending/awaiting_payment don't count
  // toward occupancy (see OCCUPYING_STATUSES), so without stopping here the
  // loop would keep seeing "room" and hand the same spot to the next
  // candidate too, before the first one's approval/payment is even decided.
  for (const registration of candidates) {
    const pack = packById[registration.targetId.toString()];
    if (!pack) continue;
    const relevantSessionIds = relevantSessionIdsForPackRegistration(pack, registration);
    if (!relevantSessionIds.includes(sessionId.toString())) continue;
    if (await packSessionsAreFull(eventId, relevantSessionIds)) continue;

    const requiresApproval = pack.approvalMode === 'manual';
    const requiresPayment = SELF_PAY_TYPES.includes(pack.paymentType);
    registration.status = requiresApproval ? 'pending' : requiresPayment ? 'awaiting_payment' : 'confirmed';
    // Marks the hold as coming from the waitlist rather than a direct ask -
    // kept even through a later approval (see approvePackRequest) so the
    // payment window that follows still gets the longer waitlist duration.
    registration.isWaitlistOffer = true;
    if (requiresPayment) registration.awaitingPaymentSince = new Date();
    await registration.save();

    const packLabel = TARGET_CONFIG.pack.label(pack);
    const requester = await User.findById(registration.userId);
    const requesterName = requester?.username || 'Alguien';

    if (requiresApproval) {
      await Notification.create({
        userId: registration.userId,
        type: 'spot_available',
        message: `Se liberó un cupo en ${packLabel}. Hemos enviado tu solicitud, que ahora está pendiente de aprobación del profesor.`,
        relatedEventId: eventId,
      });
      await Notification.create({
        userId: event.ownerUserId,
        type: 'signup_request',
        message: `${requesterName} (desde la lista de espera) quiere unirse a ${packLabel}`,
        relatedUserId: registration.userId,
        relatedEventId: eventId,
        relatedTargetType: 'pack',
        relatedTargetId: pack._id,
      });
    } else if (requiresPayment) {
      await Notification.create({
        userId: registration.userId,
        type: 'payment_required',
        message: `Se liberó un cupo en ${packLabel}. Tienes 2 horas para completar el pago y reservar tu plaza.`,
        relatedEventId: eventId,
        relatedTargetType: 'pack',
        relatedTargetId: pack._id,
      });
    } else {
      await Notification.create({
        userId: registration.userId,
        type: 'signed_up',
        message: `¡Se liberó un cupo en ${packLabel} y tu reserva se confirmó automáticamente!`,
        relatedEventId: eventId,
      });
      if (event.ownerUserId.toString() !== registration.userId.toString()) {
        await Notification.create({
          userId: event.ownerUserId,
          type: 'new_registration',
          message: `${requesterName} (desde la lista de espera) se ha inscrito a ${packLabel}`,
          relatedUserId: registration.userId,
          relatedEventId: eventId,
          relatedTargetType: 'pack',
          relatedTargetId: pack._id,
        });
      }
    }
    return;
  }
};

const createHandlers = (targetType) => {
  const { Model, paramName, label } = TARGET_CONFIG[targetType];

  // Packs have no capacity of their own - only the sessions they cover do.
  const isUnlimited = (target) => targetType === 'pack' || target.isUnlimitedCapacity;

  // A pack has no date of its own - use the earliest of the sessions it covers.
  const resolveDisplayDate = async (target) => {
    if (targetType === 'session') return target.startDatetime;
    const firstSession = await Session.findOne({ _id: { $in: target.sessionIds } }).sort({
      startDatetime: 1,
    });
    return firstSession ? firstSession.startDatetime : null;
  };

  // Past once every session it covers has already ended - mirrors the
  // client's own "every session over" convention, so the server rejects a
  // reservation attempt the UI should already have blocked (a stale client,
  // a direct API call...).
  const isTargetPast = async (target) => {
    const sessions =
      targetType === 'session' ? [target] : await Session.find({ _id: { $in: target.sessionIds } });
    if (sessions.length === 0) return false;
    const now = new Date();
    return sessions.every((s) => s.endDatetime < now);
  };

  const logCancellation = async ({ userId, event, target, cancelledBy }) => {
    await CancelledReservation.create({
      userId,
      eventId: event._id,
      eventTitle: event.title,
      eventCoverMediaUrl: event.coverImageUrl || event.coverVideoUrl,
      targetType,
      targetName: target.name,
      sessionDate: await resolveDisplayDate(target),
      cancelledBy,
    });
  };

  const resolveSelectedSessions = (req, target) => {
    if (targetType !== 'pack' || target.packType !== 'customizable') {
      return { selectedSessionIds: undefined };
    }
    const raw = Array.isArray(req.body?.selectedSessionIds) ? req.body.selectedSessionIds : [];
    const unique = [...new Set(raw.map(String))];
    if (unique.length === 0) {
      return { error: 'Selecciona al menos una sesión para tu pack' };
    }
    if (target.maxSelectableSessions && unique.length > target.maxSelectableSessions) {
      return { error: `Puedes seleccionar hasta ${target.maxSelectableSessions} sesiones` };
    }
    const allowed = new Set(target.sessionIds.map((id) => id.toString()));
    if (!unique.every((id) => allowed.has(id))) {
      return { error: 'Sesión no válida para este pack' };
    }
    return { selectedSessionIds: unique };
  };

  const loadTarget = async (req, res) => {
    const { eventId } = req.params;
    const targetId = req.params[paramName];

    const event = await Event.findById(eventId);
    if (!event) {
      res.status(404).json({ message: 'Evento no encontrado' });
      return null;
    }
    const target = await Model.findOne({ _id: targetId, eventId });
    if (!target) {
      res.status(404).json({ message: 'No encontrado' });
      return null;
    }
    return { event, target };
  };

  const signUp = async (req, res) => {
    const loaded = await loadTarget(req, res);
    if (!loaded) return;
    const { event, target } = loaded;
    const targetId = target._id;
    const requiresApproval = targetType === 'pack' && target.approvalMode === 'manual';
    const requiresPayment = targetType === 'pack' && SELF_PAY_TYPES.includes(target.paymentType);
    const phone = typeof req.body?.phone === 'string' ? req.body.phone.trim() : '';
    if (event.requiresPhoneNumber && !phone) {
      return res.status(400).json({ message: 'Indica tu número de teléfono para reservar' });
    }

    if (await isTargetPast(target)) {
      return res.status(400).json({ message: 'Este evento ya ha finalizado' });
    }

    if (!isUnlimited(target)) {
      // Session-only (isUnlimited is always true for packs) - occupancy
      // must include anyone who's in via a pack covering this session, not
      // just direct signups, or two packs (or a pack and a direct signup)
      // could each think there's room and jointly overbook it.
      const occupancy = await countSessionOccupancy(event._id, targetId);
      if (occupancy >= target.capacity) {
        return res.status(400).json({
          message: 'Está completo. Únete a la lista de espera para que te avisemos.',
        });
      }
    }

    const existing = await Registration.findOne({ userId: req.userId, targetType, targetId });

    if (requiresApproval) {
      if (existing && (existing.status === 'confirmed' || existing.status === 'pending')) {
        const confirmedCount = await countConfirmed(targetType, targetId);
        return res.status(200).json({ status: existing.status, confirmedCount });
      }

      const { selectedSessionIds, error: selectionError } = resolveSelectedSessions(req, target);
      if (selectionError) {
        return res.status(400).json({ message: selectionError });
      }
      const relevantSessionIds = selectedSessionIds ?? target.sessionIds.map(String);
      if (await packSessionsAreFull(event._id, relevantSessionIds)) {
        return res.status(400).json({
          message: 'Está completo. Únete a la lista de espera para que te avisemos.',
        });
      }

      if (existing) {
        existing.status = 'pending';
        existing.isWaitlistOffer = false;
        if (selectedSessionIds) existing.selectedSessionIds = selectedSessionIds;
        if (phone) existing.phone = phone;
        await existing.save();
      } else {
        await Registration.create({
          userId: req.userId,
          eventId: target.eventId,
          targetType,
          targetId,
          status: 'pending',
          ...(selectedSessionIds ? { selectedSessionIds } : {}),
          ...(phone ? { phone } : {}),
        });
      }

      const requester = await User.findById(req.userId);
      await Notification.create({
        userId: event.ownerUserId,
        type: 'signup_request',
        message: `${requester.username} quiere unirse a ${label(target)}`,
        relatedUserId: req.userId,
        relatedEventId: target.eventId,
        relatedTargetType: targetType,
        relatedTargetId: targetId,
      });

      const confirmedCount = await countConfirmed(targetType, targetId);
      return res.status(200).json({ status: 'pending', confirmedCount });
    }

    if (requiresPayment) {
      if (existing && (existing.status === 'confirmed' || existing.status === 'awaiting_payment')) {
        const confirmedCount = await countConfirmed(targetType, targetId);
        return res.status(200).json({ status: existing.status, confirmedCount });
      }

      const { selectedSessionIds, error: selectionError } = resolveSelectedSessions(req, target);
      if (selectionError) {
        return res.status(400).json({ message: selectionError });
      }
      const relevantSessionIds = selectedSessionIds ?? target.sessionIds.map(String);
      if (await packSessionsAreFull(event._id, relevantSessionIds)) {
        return res.status(400).json({
          message: 'Está completo. Únete a la lista de espera para que te avisemos.',
        });
      }

      if (existing) {
        existing.status = 'awaiting_payment';
        existing.awaitingPaymentSince = new Date();
        existing.isWaitlistOffer = false;
        if (selectedSessionIds) existing.selectedSessionIds = selectedSessionIds;
        if (phone) existing.phone = phone;
        await existing.save();
      } else {
        await Registration.create({
          userId: req.userId,
          eventId: target.eventId,
          targetType,
          targetId,
          status: 'awaiting_payment',
          awaitingPaymentSince: new Date(),
          ...(selectedSessionIds ? { selectedSessionIds } : {}),
          ...(phone ? { phone } : {}),
        });
      }
      await Notification.create({
        userId: req.userId,
        type: 'payment_required',
        message: `Completa el pago para reservar tu plaza en ${label(target)}`,
        relatedEventId: target.eventId,
        relatedTargetType: targetType,
        relatedTargetId: targetId,
      });

      const confirmedCount = await countConfirmed(targetType, targetId);
      return res.status(200).json({ status: 'awaiting_payment', confirmedCount });
    }

    if (!existing || existing.status !== 'confirmed') {
      const { selectedSessionIds, error: selectionError } = resolveSelectedSessions(req, target);
      if (selectionError) {
        return res.status(400).json({ message: selectionError });
      }
      if (targetType === 'pack') {
        const relevantSessionIds = selectedSessionIds ?? target.sessionIds.map(String);
        if (await packSessionsAreFull(event._id, relevantSessionIds)) {
          return res.status(400).json({
            message: 'Está completo. Únete a la lista de espera para que te avisemos.',
          });
        }
      }

      if (existing) {
        existing.status = 'confirmed';
        if (selectedSessionIds) existing.selectedSessionIds = selectedSessionIds;
        if (phone) existing.phone = phone;
        await existing.save();
      } else {
        await Registration.create({
          userId: req.userId,
          eventId: target.eventId,
          targetType,
          targetId,
          status: 'confirmed',
          ...(selectedSessionIds ? { selectedSessionIds } : {}),
          ...(phone ? { phone } : {}),
        });
      }
      await Notification.create({
        userId: req.userId,
        type: 'signed_up',
        message: `Te has inscrito a ${label(target)}`,
        relatedEventId: target.eventId,
      });
      if (event.ownerUserId.toString() !== req.userId) {
        const requester = await User.findById(req.userId);
        await Notification.create({
          userId: event.ownerUserId,
          type: 'new_registration',
          message: `${requester.username} se ha inscrito a ${label(target)}`,
          relatedUserId: req.userId,
          relatedEventId: target.eventId,
          relatedTargetType: targetType,
          relatedTargetId: targetId,
        });
      }

      if (!isUnlimited(target)) {
        const updatedCount = await countConfirmed(targetType, targetId);
        const remaining = target.capacity - updatedCount;
        if (remaining === 0) {
          await Notification.create({
            userId: event.ownerUserId,
            type: 'capacity_full',
            message: `El aforo de ${label(target)} está completo`,
            relatedEventId: target.eventId,
            relatedTargetType: targetType,
            relatedTargetId: targetId,
          });
          await notifySavedEventWatchers(
            target.eventId,
            'saved_event_capacity_full',
            `El aforo de ${label(target)} está completo`
          );
        } else if (remaining === 5) {
          await notifySavedEventWatchers(
            target.eventId,
            'saved_event_capacity_low',
            `Quedan 5 plazas en ${label(target)}`
          );
        }
      }
    }

    const confirmedCount = await countConfirmed(targetType, targetId);
    return res.status(200).json({ status: 'confirmed', confirmedCount });
  };

  const freeUpSpot = async (target, ownerUserId, registration) => {
    if (targetType === 'session') {
      if (isUnlimited(target)) return;
      // Same rule as promoteWaitlistForSession: a freed spot only gets
      // passed on while the session hasn't started yet.
      if (target.startDatetime <= new Date()) return;
      const confirmedCount = await countConfirmed(targetType, target._id);
      if (confirmedCount >= target.capacity) return;

      // Promote whoever has been waiting longest, same deterministic
      // FIFO model as packs - no more mass notify-and-race between
      // everyone on the list.
      const next = await Registration.findOne({
        targetType,
        targetId: target._id,
        status: 'waitlisted',
      }).sort({ createdAt: 1 });

      // Only announce the spot as "freed" to the owner/watchers if nobody
      // on the waitlist is about to auto-claim it - otherwise it never
      // actually becomes available for a new direct signup.
      if (!next && confirmedCount === target.capacity - 1) {
        await Notification.create({
          userId: ownerUserId,
          type: 'spot_freed',
          message: `Se ha liberado una plaza en ${label(target)}`,
          relatedEventId: target.eventId,
          relatedTargetType: targetType,
          relatedTargetId: target._id,
        });
        await notifySavedEventWatchers(
          target.eventId,
          'saved_event_spot_freed',
          `Se ha liberado una plaza en ${label(target)}`
        );
      }

      if (next) {
        next.status = 'confirmed';
        await next.save();

        await Notification.create({
          userId: next.userId,
          type: 'signed_up',
          message: `¡Se liberó un cupo en ${label(target)} y tu reserva se confirmó automáticamente!`,
          relatedEventId: target.eventId,
        });
        if (ownerUserId.toString() !== next.userId.toString()) {
          const requester = await User.findById(next.userId);
          await Notification.create({
            userId: ownerUserId,
            type: 'new_registration',
            message: `${requester?.username || 'Alguien'} (desde la lista de espera) se ha inscrito a ${label(target)}`,
            relatedUserId: next.userId,
            relatedEventId: target.eventId,
            relatedTargetType: targetType,
            relatedTargetId: target._id,
          });
        }

        const updatedCount = await countConfirmed(targetType, target._id);
        if (updatedCount === target.capacity) {
          await Notification.create({
            userId: ownerUserId,
            type: 'capacity_full',
            message: `El aforo de ${label(target)} está completo`,
            relatedEventId: target.eventId,
            relatedTargetType: targetType,
            relatedTargetId: target._id,
          });
          await notifySavedEventWatchers(
            target.eventId,
            'saved_event_capacity_full',
            `El aforo de ${label(target)} está completo`
          );
        }
      }

      // A pack covering this session may also have waitlisted candidates
      // now able to book it.
      await promoteWaitlistForSession(target.eventId, target._id);
      return;
    }

    // Pack: capacity lives on the sessions it covers, not the pack itself -
    // freeing this registration frees a slot in each of those sessions, so
    // re-run the cross-pack waitlist promotion for every one of them.
    const sessionIds = relevantSessionIdsForPackRegistration(target, registration);
    for (const sessionId of sessionIds) {
      await promoteWaitlistForSession(target.eventId, sessionId);
    }
  };

  const cancelSignUp = async (req, res) => {
    const loaded = await loadTarget(req, res);
    if (!loaded) return;
    const { event, target } = loaded;
    const targetId = target._id;

    if (await isTargetPast(target)) {
      return res.status(400).json({ message: 'Este evento ya ha finalizado' });
    }

    const deleted = await Registration.findOneAndDelete({
      userId: req.userId,
      targetType,
      targetId,
      status: 'confirmed',
    });

    let abandoned = null;
    if (!deleted) {
      abandoned = await Registration.findOneAndDelete({
        userId: req.userId,
        targetType,
        targetId,
        status: { $in: ['pending', 'awaiting_payment'] },
      });
      // A payment hold blocks its spot (see OCCUPYING_STATUSES), and a
      // pending request may be the one a waitlist promotion gave first
      // refusal to (see promoteWaitlistForSession) - giving either up early
      // must re-run the same waitlist promotion as any other freed spot,
      // same as letting a hold expire would (paymentHoldJob) or the
      // organizer rejecting the request would (rejectPackRequest).
      if (abandoned?.status === 'awaiting_payment' || abandoned?.status === 'pending') {
        await freeUpSpot(target, event.ownerUserId, abandoned);
      }
    }

    if (deleted) {
      await freeUpSpot(target, event.ownerUserId, deleted);
      await logCancellation({ userId: req.userId, event, target, cancelledBy: 'self' });

      await Notification.create({
        userId: req.userId,
        type: 'self_cancel_confirmed',
        message: `Has cancelado tu reserva en ${label(target)}`,
        relatedEventId: target.eventId,
      });
      if (event.ownerUserId.toString() !== req.userId) {
        const canceller = await User.findById(req.userId);
        await Notification.create({
          userId: event.ownerUserId,
          type: 'registrant_cancelled',
          message: `${canceller.username} ha cancelado su reserva en ${label(target)}`,
          relatedUserId: req.userId,
          relatedEventId: target.eventId,
          relatedTargetType: targetType,
          relatedTargetId: targetId,
        });
      }
    }

    const confirmedCount = await countConfirmed(targetType, targetId);
    return res.status(200).json({ status: null, confirmedCount });
  };

  const joinWaitlist = async (req, res) => {
    const loaded = await loadTarget(req, res);
    if (!loaded) return;
    const { event, target } = loaded;
    const targetId = target._id;

    if (await isTargetPast(target)) {
      return res.status(400).json({ message: 'Este evento ya ha finalizado' });
    }

    if (targetType === 'pack') {
      const { selectedSessionIds, error: selectionError } = resolveSelectedSessions(req, target);
      if (selectionError) {
        return res.status(400).json({ message: selectionError });
      }
      const relevantSessionIds = selectedSessionIds ?? target.sessionIds.map(String);
      if (!(await packSessionsAreFull(event._id, relevantSessionIds))) {
        return res.status(400).json({ message: 'Todavía hay cupo disponible, puedes inscribirte directamente' });
      }

      const existing = await Registration.findOne({ userId: req.userId, targetType, targetId });
      const confirmedCount = await countConfirmed(targetType, targetId);
      if (existing) {
        if (existing.status === 'confirmed') {
          return res.status(200).json({ status: 'confirmed', confirmedCount });
        }
        if (existing.status === 'waitlisted' && selectedSessionIds) {
          existing.selectedSessionIds = selectedSessionIds;
          await existing.save();
        }
      } else {
        await Registration.create({
          userId: req.userId,
          eventId: target.eventId,
          targetType,
          targetId,
          status: 'waitlisted',
          ...(selectedSessionIds ? { selectedSessionIds } : {}),
        });
        await Notification.create({
          userId: req.userId,
          type: 'waitlisted',
          message: `Te avisaremos si hay un cupo disponible en ${label(target)}`,
          relatedEventId: target.eventId,
        });
        if (event.ownerUserId.toString() !== req.userId) {
          const requester = await User.findById(req.userId);
          await Notification.create({
            userId: event.ownerUserId,
            type: 'waitlist_joined',
            message: `${requester.username} se ha unido a la lista de espera de ${label(target)}`,
            relatedUserId: req.userId,
            relatedEventId: target.eventId,
            relatedTargetType: targetType,
            relatedTargetId: target._id,
          });
        }
      }
      return res.status(200).json({ status: 'waitlisted', confirmedCount });
    }

    if (isUnlimited(target)) {
      return res.status(400).json({ message: 'Este aforo es ilimitado, puedes inscribirte directamente' });
    }
    const confirmedCount = await countConfirmed(targetType, targetId);
    if (confirmedCount < target.capacity) {
      return res.status(400).json({ message: 'Todavía hay cupo disponible, puedes inscribirte directamente' });
    }

    const existing = await Registration.findOne({ userId: req.userId, targetType, targetId });
    if (existing) {
      if (existing.status === 'confirmed') {
        return res.status(200).json({ status: 'confirmed', confirmedCount });
      }
    } else {
      await Registration.create({
        userId: req.userId,
        eventId: target.eventId,
        targetType,
        targetId,
        status: 'waitlisted',
      });
      await Notification.create({
        userId: req.userId,
        type: 'waitlisted',
        message: `Te avisaremos si hay un cupo disponible en ${label(target)}`,
        relatedEventId: target.eventId,
      });
      if (event.ownerUserId.toString() !== req.userId) {
        const requester = await User.findById(req.userId);
        await Notification.create({
          userId: event.ownerUserId,
          type: 'waitlist_joined',
          message: `${requester.username} se ha unido a la lista de espera de ${label(target)}`,
          relatedUserId: req.userId,
          relatedEventId: target.eventId,
          relatedTargetType: targetType,
          relatedTargetId: target._id,
        });
      }
    }

    return res.status(200).json({ status: 'waitlisted', confirmedCount });
  };

  const leaveWaitlist = async (req, res) => {
    const loaded = await loadTarget(req, res);
    if (!loaded) return;
    const { target } = loaded;

    if (await isTargetPast(target)) {
      return res.status(400).json({ message: 'Este evento ya ha finalizado' });
    }

    await Registration.deleteOne({
      userId: req.userId,
      targetType,
      targetId: target._id,
      status: 'waitlisted',
    });

    const confirmedCount = await countConfirmed(targetType, target._id);
    return res.status(200).json({ status: null, confirmedCount });
  };

  const getRegistrants = async (req, res) => {
    const loaded = await loadTarget(req, res);
    if (!loaded) return;
    const { event, target } = loaded;

    if (event.ownerUserId.toString() !== req.userId) {
      return res.status(403).json({ message: 'No autorizado' });
    }

    const directRegistrations = await Registration.find({ targetType, targetId: target._id });

    let packRegistrations = [];
    let packInfoByRegistrationId = {};
    if (targetType === 'session') {
      ({ registrations: packRegistrations, packInfoByRegistrationId } =
        await findPackRegistrationsForSession(event._id, target._id));
    }

    const allRegistrations = [...directRegistrations, ...packRegistrations].sort(
      (a, b) => a.createdAt - b.createdAt
    );

    const userIds = allRegistrations.map((r) => r.userId);
    const [users, profiles] = await Promise.all([
      User.find({ _id: { $in: userIds } }),
      Profile.find({ userId: { $in: userIds } }),
    ]);
    const usernameById = {};
    users.forEach((u) => {
      usernameById[u._id.toString()] = u.username;
    });
    const profileByUser = {};
    profiles.forEach((p) => {
      profileByUser[p.userId.toString()] = p;
    });

    const registrants = allRegistrations.map((r) => {
      const uid = r.userId.toString();
      const profile = profileByUser[uid];
      const packInfo = packInfoByRegistrationId[r._id.toString()] || null;
      return {
        userId: uid,
        username: usernameById[uid] || '',
        displayName: profile?.displayName || '',
        profileImage: profile?.profileImage || null,
        status: r.status,
        phone: r.phone || null,
        selectedSessionIds: (r.selectedSessionIds || []).map((id) => id.toString()),
        hasPaid: r.hasPaid,
        paymentProofUrl: r.paymentProofUrl || null,
        viaPack: packInfo?.name || null,
        viaPackId: packInfo?.packId || null,
        viaPackPaymentType: packInfo?.paymentType || null,
        attended: targetType === 'session' &&
          (r.attendedSessionIds || []).some((id) => id.toString() === target._id.toString()),
        createdAt: r.createdAt,
      };
    });

    return res.status(200).json({ registrants });
  };

  const revokeRegistration = async (req, res) => {
    const loaded = await loadTarget(req, res);
    if (!loaded) return;
    const { event, target } = loaded;

    if (event.ownerUserId.toString() !== req.userId) {
      return res.status(403).json({ message: 'No autorizado' });
    }

    const { userId } = req.params;
    const deleted = await Registration.findOneAndDelete({
      userId,
      targetType,
      targetId: target._id,
      status: 'confirmed',
    });
    if (!deleted) return res.status(404).json({ message: 'Inscripción no encontrada' });

    await freeUpSpot(target, event.ownerUserId, deleted);
    await logCancellation({ userId, event, target, cancelledBy: 'organizer' });

    await Notification.create({
      userId,
      type: 'registration_revoked',
      message: `Tu inscripción a ${label(target)} ha sido cancelada por el organizador`,
      relatedEventId: target.eventId,
      relatedTargetType: targetType,
      relatedTargetId: target._id,
    });

    const confirmedCount = await countConfirmed(targetType, target._id);
    return res.status(200).json({ status: null, confirmedCount });
  };

  return { signUp, cancelSignUp, joinWaitlist, leaveWaitlist, getRegistrants, revokeRegistration };
};

const sessionHandlers = createHandlers('session');
const packHandlers = createHandlers('pack');

const approvePackRequest = async (req, res) => {
  const { eventId, packId, userId } = req.params;

  const event = await Event.findById(eventId);
  if (!event) return res.status(404).json({ message: 'Evento no encontrado' });
  if (event.ownerUserId.toString() !== req.userId) {
    return res.status(403).json({ message: 'No autorizado' });
  }

  const pack = await Pack.findOne({ _id: packId, eventId });
  if (!pack) return res.status(404).json({ message: 'Pack no encontrado' });

  const registration = await Registration.findOne({ userId, targetType: 'pack', targetId: packId, status: 'pending' });
  if (!registration) return res.status(404).json({ message: 'Solicitud no encontrada' });

  const requiresPayment = SELF_PAY_TYPES.includes(pack.paymentType);
  registration.status = requiresPayment ? 'awaiting_payment' : 'confirmed';
  // isWaitlistOffer isn't touched here - keep whatever origin it already had
  // (this request may itself have come from a waitlist promotion) so the
  // payment hold that starts now still gets the right duration for it.
  if (requiresPayment) registration.awaitingPaymentSince = new Date();
  await registration.save();

  await Notification.create({
    userId,
    type: requiresPayment ? 'payment_required' : 'signup_approved',
    message: requiresPayment
      ? `Tu solicitud para ${TARGET_CONFIG.pack.label(pack)} fue aprobada. Completa el pago para reservar tu plaza`
      : `Tu inscripción a ${TARGET_CONFIG.pack.label(pack)} ha sido aprobada`,
    relatedEventId: eventId,
    relatedTargetType: 'pack',
    relatedTargetId: packId,
  });

  const confirmedCount = await countConfirmed('pack', packId);
  return res.status(200).json({ status: registration.status, confirmedCount });
};

const rejectPackRequest = async (req, res) => {
  const { eventId, packId, userId } = req.params;

  const event = await Event.findById(eventId);
  if (!event) return res.status(404).json({ message: 'Evento no encontrado' });
  if (event.ownerUserId.toString() !== req.userId) {
    return res.status(403).json({ message: 'No autorizado' });
  }

  const pack = await Pack.findOne({ _id: packId, eventId });
  if (!pack) return res.status(404).json({ message: 'Pack no encontrado' });

  const registration = await Registration.findOneAndDelete({
    userId,
    targetType: 'pack',
    targetId: packId,
    status: 'pending',
  });
  if (!registration) return res.status(404).json({ message: 'Solicitud no encontrada' });

  await Notification.create({
    userId,
    type: 'signup_rejected',
    message: `Tu inscripción a ${TARGET_CONFIG.pack.label(pack)} ha sido rechazada`,
    relatedEventId: eventId,
    relatedTargetType: 'pack',
    relatedTargetId: packId,
  });

  // This request may have been the one candidate a waitlist promotion gave
  // first refusal to (see promoteWaitlistForSession) - rejecting it must
  // give the next person in that queue their turn, same as it would once
  // the organizer's decision had gone the other way and actually confirmed.
  const sessionIds = relevantSessionIdsForPackRegistration(pack, registration);
  for (const sessionId of sessionIds) {
    await promoteWaitlistForSession(eventId, sessionId);
  }

  const confirmedCount = await countConfirmed('pack', packId);
  return res.status(200).json({ status: null, confirmedCount });
};

const setPackPaymentStatus = async (req, res) => {
  const { eventId, packId, userId } = req.params;

  const event = await Event.findById(eventId);
  if (!event) return res.status(404).json({ message: 'Evento no encontrado' });
  if (event.ownerUserId.toString() !== req.userId) {
    return res.status(403).json({ message: 'No autorizado' });
  }

  const pack = await Pack.findOne({ _id: packId, eventId });
  if (!pack) return res.status(404).json({ message: 'Pack no encontrado' });

  const registration = await Registration.findOne({ userId, targetType: 'pack', targetId: packId });
  if (!registration) return res.status(404).json({ message: 'Inscripción no encontrada' });

  registration.hasPaid = Boolean(req.body?.hasPaid);

  // A self-pay registration (online/bizum/bank_transfer) is normally already
  // confirmed by the time this is called (uploadPaymentProof confirms it
  // directly), but this is also a manual fallback for the organizer - e.g.
  // if the student paid without managing to upload a screenshot - so it
  // still needs to be able to confirm an awaiting_payment registration
  // itself. Efectivo is already confirmed by this point either way, so this
  // never applies to it.
  const nowConfirmed =
    SELF_PAY_TYPES.includes(pack.paymentType) &&
    registration.hasPaid &&
    registration.status === 'awaiting_payment';
  // This registration already occupies its spot as awaiting_payment, so
  // excludeRegistrationId keeps it from being counted as "someone else"
  // filling its own slot - only a genuinely different occupant should be
  // able to make this check report the session as full.
  let capacityLost = false;
  if (nowConfirmed) {
    const relevantSessionIds = relevantSessionIdsForPackRegistration(pack, registration);
    capacityLost = await packSessionsAreFull(eventId, relevantSessionIds, registration._id);
    registration.status = capacityLost ? 'waitlisted' : 'confirmed';
    registration.awaitingPaymentSince = null;
  }

  await registration.save();

  if (nowConfirmed) {
    await Notification.create({
      userId,
      type: capacityLost ? 'waitlisted' : 'signed_up',
      message: capacityLost
        ? `El aforo de ${TARGET_CONFIG.pack.label(pack)} se completó antes de poder confirmar tu plaza. Te hemos puesto en la lista de espera y te avisaremos si se libera un hueco. Como ya has pagado, contacta con el organizador del evento para resolverlo - ATRYUM no gestiona los pagos.`
        : `Te has inscrito a ${TARGET_CONFIG.pack.label(pack)}`,
      relatedEventId: eventId,
    });
  }

  return res.status(200).json({ hasPaid: registration.hasPaid });
};

// The student uploads a screenshot as proof of payment, for any self-pay
// type (online/bizum/bank_transfer) - none of them have a gateway
// this app can verify against directly. This is what confirms the
// registration (awaiting_payment -> confirmed) - the organizer can view the
// screenshot to verify it, but their review isn't a gate on the student
// attending.
const uploadPaymentProof = async (req, res) => {
  const { eventId, packId } = req.params;

  if (!req.file) {
    return res.status(400).json({ message: 'No se recibió ninguna imagen' });
  }
  const uploadedUrl = `/uploads/${req.file.filename}`;

  const event = await Event.findById(eventId);
  if (!event) {
    deleteUploadedFile(uploadedUrl);
    return res.status(404).json({ message: 'Evento no encontrado' });
  }

  const pack = await Pack.findOne({ _id: packId, eventId });
  if (!pack) {
    deleteUploadedFile(uploadedUrl);
    return res.status(404).json({ message: 'Pack no encontrado' });
  }
  if (!SELF_PAY_TYPES.includes(pack.paymentType)) {
    deleteUploadedFile(uploadedUrl);
    return res.status(400).json({ message: 'Este pack se paga en efectivo, no necesita comprobante' });
  }
  if (await isPackPast(pack)) {
    deleteUploadedFile(uploadedUrl);
    return res.status(400).json({ message: 'Este evento ya ha finalizado' });
  }

  const registration = await Registration.findOne({
    userId: req.userId,
    targetType: 'pack',
    targetId: packId,
  });
  if (!registration) {
    deleteUploadedFile(uploadedUrl);
    return res.status(404).json({ message: 'No estás inscrito en este pack' });
  }

  const previousProof = registration.paymentProofUrl;
  const wasAwaitingPayment = registration.status === 'awaiting_payment';
  registration.paymentProofUrl = uploadedUrl;
  registration.hasPaid = true;
  // This registration already occupies its spot as awaiting_payment, so
  // excludeRegistrationId keeps it from being counted as "someone else"
  // filling its own slot - only a genuinely different occupant should be
  // able to make this check report the session as full.
  let capacityLost = false;
  if (wasAwaitingPayment) {
    const relevantSessionIds = relevantSessionIdsForPackRegistration(pack, registration);
    capacityLost = await packSessionsAreFull(eventId, relevantSessionIds, registration._id);
    registration.status = capacityLost ? 'waitlisted' : 'confirmed';
    registration.awaitingPaymentSince = null;
  }
  await registration.save();
  deleteUploadedFile(previousProof);

  const payer = await User.findById(req.userId);
  const packLabel = TARGET_CONFIG.pack.label(pack);
  await Notification.create({
    userId: event.ownerUserId,
    type: 'payment_proof_submitted',
    message: capacityLost
      ? `${payer.username} subió un comprobante de pago de ${packLabel}, pero el aforo ya se había completado. Su plaza quedó en lista de espera - contacta con ${payer.username} para resolver el pago.`
      : `${payer.username} ha subido un comprobante de pago de ${packLabel}`,
    relatedUserId: req.userId,
    relatedEventId: eventId,
    relatedTargetType: 'pack',
    relatedTargetId: packId,
  });
  if (wasAwaitingPayment) {
    await Notification.create({
      userId: req.userId,
      type: capacityLost ? 'waitlisted' : 'signed_up',
      message: capacityLost
        ? `El aforo de ${packLabel} se completó antes de poder confirmar tu plaza. Te hemos puesto en la lista de espera y te avisaremos si se libera un hueco. Como ya has pagado, contacta con el organizador del evento para resolverlo - ATRYUM no gestiona los pagos.`
        : `Te has inscrito a ${packLabel}`,
      relatedEventId: eventId,
    });
  }

  return res.status(200).json({ registration: registration.toJSON() });
};

// The organizer decides an uploaded payment proof was wrong/fraudulent -
// reverts the registration to awaiting_payment so the student must upload a
// valid one, reusing the normal payment-hold expiry (paymentHoldJob) as the
// backstop if they never do. Only applies to self-pay packs with a proof
// already on file - a plain 'no has pagado' correction goes through
// setPackPaymentStatus instead.
const rejectPaymentProof = async (req, res) => {
  const { eventId, packId, userId } = req.params;

  const event = await Event.findById(eventId);
  if (!event) return res.status(404).json({ message: 'Evento no encontrado' });
  if (event.ownerUserId.toString() !== req.userId) {
    return res.status(403).json({ message: 'No autorizado' });
  }

  const pack = await Pack.findOne({ _id: packId, eventId });
  if (!pack) return res.status(404).json({ message: 'Pack no encontrado' });

  const registration = await Registration.findOne({ userId, targetType: 'pack', targetId: packId });
  if (!registration) return res.status(404).json({ message: 'Inscripción no encontrada' });
  if (!registration.paymentProofUrl) {
    return res.status(400).json({ message: 'Esta inscripción no tiene ningún comprobante que rechazar' });
  }

  deleteUploadedFile(registration.paymentProofUrl);
  registration.paymentProofUrl = null;
  registration.hasPaid = false;
  registration.status = 'awaiting_payment';
  registration.awaitingPaymentSince = new Date();
  await registration.save();

  const packLabel = TARGET_CONFIG.pack.label(pack);
  const holdMs = registration.isWaitlistOffer ? WAITLIST_PAYMENT_HOLD_MS : DIRECT_PAYMENT_HOLD_MS;
  const holdLabel = holdMs >= 60 * 60 * 1000 ? `${Math.round(holdMs / (60 * 60 * 1000))} horas` : `${Math.round(holdMs / (60 * 1000))} minutos`;
  await Notification.create({
    userId,
    type: 'payment_rejected',
    message: `Tu comprobante de pago de ${packLabel} fue rechazado por el organizador. Sube uno válido en los próximos ${holdLabel} o perderás tu plaza.`,
    relatedEventId: eventId,
    relatedTargetType: 'pack',
    relatedTargetId: packId,
  });

  return res.status(200).json({ registration: registration.toJSON() });
};

const markSessionAttendance = async (req, res) => {
  const { eventId, sessionId, userId } = req.params;
  const attended = Boolean(req.body?.attended);

  const event = await Event.findById(eventId);
  if (!event) return res.status(404).json({ message: 'Evento no encontrado' });
  if (event.ownerUserId.toString() !== req.userId) {
    return res.status(403).json({ message: 'No autorizado' });
  }

  const session = await Session.findOne({ _id: sessionId, eventId });
  if (!session) return res.status(404).json({ message: 'Sesión no encontrada' });

  let registration = await Registration.findOne({ userId, targetType: 'session', targetId: sessionId });
  if (!registration) {
    const { registrations } = await findPackRegistrationsForSession(eventId, sessionId);
    registration = registrations.find((r) => r.userId.toString() === userId) || null;
  }
  if (!registration) return res.status(404).json({ message: 'Inscripción no encontrada' });

  const alreadyAttended = registration.attendedSessionIds
    .map((id) => id.toString())
    .includes(sessionId.toString());

  if (attended && !alreadyAttended) {
    registration.attendedSessionIds.push(sessionId);
    await registration.save();
  } else if (!attended && alreadyAttended) {
    registration.attendedSessionIds = registration.attendedSessionIds.filter(
      (id) => id.toString() !== sessionId.toString()
    );
    await registration.save();
  }

  return res.status(200).json({ attended });
};

const notifyRegistrantsOfUpdate = async (
  targetType,
  targetId,
  eventId,
  targetName,
  { scheduleChanged = true, locationChanged = false } = {}
) => {
  const registrations = await Registration.find({
    targetType,
    targetId,
    status: { $in: ['confirmed', 'waitlisted', 'pending', 'awaiting_payment'] },
  });
  if (registrations.length === 0) return;

  const notices = [];
  if (locationChanged) {
    notices.push({
      type: 'location_updated',
      message: `La ubicación de "${targetName}" que reservaste ha cambiado`,
    });
  }
  if (scheduleChanged) {
    notices.push({
      type: 'target_updated',
      message:
        targetType === 'session'
          ? `La sesión "${targetName}" que reservaste ha sido modificada`
          : `El pack "${targetName}" que reservaste ha sido modificado`,
    });
  }
  if (notices.length === 0) return;

  await Notification.createMany(
    registrations.flatMap((r) =>
      notices.map((notice) => ({
        userId: r.userId,
        type: notice.type,
        message: notice.message,
        relatedEventId: eventId,
      }))
    )
  );
};

const announceToRegistrants = async (targetType, targetId, eventId, targetName, message) => {
  const registrations = await Registration.find({
    targetType,
    targetId,
    status: { $in: ['confirmed', 'waitlisted', 'pending', 'awaiting_payment'] },
  });
  if (registrations.length === 0) return;

  await Notification.createMany(
    registrations.map((r) => ({
      userId: r.userId,
      type: 'organizer_announcement',
      message: `${targetName}: ${message}`,
      relatedEventId: eventId,
    }))
  );
};

// Every session/pack the user has ever signed up for (any status), each
// paired with the full enriched event it belongs to so the frontend can
// navigate straight into EventDetailScreen without a second fetch.
// Every pending pack signup request across every event the user owns, so a
// Pro organizer can review them in one place instead of pack-by-pack.
const getMyPendingRequests = async (req, res) => {
  const myEvents = await Event.find({ ownerUserId: req.userId });
  const eventIds = myEvents.map((e) => e._id);
  if (eventIds.length === 0) return res.json({ requests: [] });

  const registrations = await Registration.find({
    eventId: { $in: eventIds },
    targetType: 'pack',
    status: 'pending',
  }).sort({ createdAt: -1 });
  if (registrations.length === 0) return res.json({ requests: [] });

  const packIds = [...new Set(registrations.map((r) => r.targetId.toString()))];
  const userIds = [...new Set(registrations.map((r) => r.userId.toString()))];

  const [packs, users, profiles] = await Promise.all([
    Pack.find({ _id: { $in: packIds } }),
    User.find({ _id: { $in: userIds } }),
    Profile.find({ userId: { $in: userIds } }),
  ]);

  const eventById = {};
  for (const e of myEvents) eventById[e.id] = e;
  const packById = {};
  for (const p of packs) packById[p.id] = p;
  const usernameByUser = {};
  for (const u of users) usernameByUser[u.id] = u.username;
  const profileByUser = {};
  for (const p of profiles) profileByUser[p.userId.toString()] = p.toJSON();

  const requests = registrations
    .map((reg) => {
      const event = eventById[reg.eventId.toString()];
      const pack = packById[reg.targetId.toString()];
      if (!event || !pack) return null;
      const profile = profileByUser[reg.userId.toString()];
      return {
        id: reg.id,
        eventId: event.id,
        eventTitle: event.title,
        eventCoverMediaUrl: event.coverImageUrl || event.coverVideoUrl,
        packId: pack.id,
        packName: pack.name,
        userId: reg.userId.toString(),
        username: usernameByUser[reg.userId.toString()] || '',
        displayName: profile?.displayName || '',
        profileImage: profile?.profileImage || null,
        createdAt: reg.createdAt,
      };
    })
    .filter(Boolean);

  return res.json({ requests });
};

const getMyReservations = async (req, res) => {
  const registrations = await Registration.find({ userId: req.userId }).sort({ createdAt: -1 });
  if (registrations.length === 0) return res.json({ reservations: [] });

  const eventIds = [...new Set(registrations.map((r) => r.eventId.toString()))];
  const events = await Event.find({ _id: { $in: eventIds } });
  const enrichedEvents = await attachSessionsAndPacks(events, req.userId);
  const eventById = {};
  for (const e of enrichedEvents) eventById[e.id] = e;

  const now = Date.now();
  const reservations = registrations
    .map((reg) => {
      const event = eventById[reg.eventId.toString()];
      if (!event) return null;

      let targetName;
      let relevantSessions;
      let price = null;
      let paymentType = null;

      if (reg.targetType === 'session') {
        const session = event.sessions.find((s) => s.id === reg.targetId.toString());
        if (!session) return null;
        targetName = session.name;
        relevantSessions = [session];
      } else {
        const pack = event.packs.find((p) => p.id === reg.targetId.toString());
        if (!pack) return null;
        targetName = pack.name;
        const coveredIds =
          pack.packType === 'fixed'
            ? pack.sessionIds
            : (reg.selectedSessionIds || []).map((id) => id.toString());
        relevantSessions = event.sessions.filter((s) => coveredIds.includes(s.id));
        price = pack.price;
        paymentType = pack.paymentType;
      }

      const futureSessions = relevantSessions.filter(
        (s) => new Date(s.startDatetime).getTime() >= now
      );
      const isPast = relevantSessions.length > 0 && futureSessions.length === 0;
      const dateSource = isPast ? relevantSessions : futureSessions.length ? futureSessions : relevantSessions;
      const sessionDate = dateSource.length
        ? new Date(
            isPast
              ? Math.max(...dateSource.map((s) => new Date(s.startDatetime).getTime()))
              : Math.min(...dateSource.map((s) => new Date(s.startDatetime).getTime()))
          )
        : null;

      return {
        id: reg.id,
        targetType: reg.targetType,
        targetId: reg.targetId.toString(),
        targetName,
        status: reg.status,
        hasPaid: reg.hasPaid,
        sessionDate,
        isPast,
        price,
        paymentType,
        event,
      };
    })
    .filter(Boolean);

  return res.json({ reservations });
};

const getMyCancelledReservations = async (req, res) => {
  const cancellations = await CancelledReservation.find({ userId: req.userId }).sort({
    cancelledAt: -1,
  });
  return res.json({ cancellations: cancellations.map((c) => c.toJSON()) });
};

module.exports = {
  signUpForSession: sessionHandlers.signUp,
  cancelSessionSignUp: sessionHandlers.cancelSignUp,
  joinSessionWaitlist: sessionHandlers.joinWaitlist,
  leaveSessionWaitlist: sessionHandlers.leaveWaitlist,
  getSessionRegistrants: sessionHandlers.getRegistrants,
  markSessionAttendance,
  signUpForPack: packHandlers.signUp,
  cancelPackSignUp: packHandlers.cancelSignUp,
  joinPackWaitlist: packHandlers.joinWaitlist,
  leavePackWaitlist: packHandlers.leaveWaitlist,
  getPackRegistrants: packHandlers.getRegistrants,
  revokePackRegistration: packHandlers.revokeRegistration,
  approvePackRequest,
  rejectPackRequest,
  setPackPaymentStatus,
  uploadPaymentProof,
  rejectPaymentProof,
  notifyRegistrantsOfUpdate,
  announceToRegistrants,
  getMyReservations,
  getMyCancelledReservations,
  getMyPendingRequests,
  notifySavedEventWatchers,
  promoteWaitlistForSession,
  relevantSessionIdsForPackRegistration,
};
