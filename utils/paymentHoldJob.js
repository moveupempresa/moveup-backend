const Registration = require('../models/Registration');
const Pack = require('../models/Pack');
const Notification = require('../models/Notification');
const {
  promoteWaitlistForSession,
  relevantSessionIdsForPackRegistration,
} = require('../controllers/registrationController');
const { DIRECT_PAYMENT_HOLD_MS, WAITLIST_PAYMENT_HOLD_MS } = require('./paymentHoldConfig');

const CHECK_INTERVAL_MS = 60 * 1000;

// Self-pay packs (see SELF_PAY_TYPES in registrationController) sit at
// 'awaiting_payment' until the student uploads a payment screenshot. That
// hold isn't meant to last forever - the app tells the student they have 15
// minutes (see PaymentScreen's countdown banner) for a direct signup, or 2
// hours if the spot was offered from the waitlist (isWaitlistOffer) - so
// this releases any registration that's still unpaid once its own window
// has passed.
const runPaymentHoldExpiry = async () => {
  const now = Date.now();
  const expired = await Registration.find({
    status: 'awaiting_payment',
    $or: [
      {
        isWaitlistOffer: true,
        awaitingPaymentSince: { $ne: null, $lte: new Date(now - WAITLIST_PAYMENT_HOLD_MS) },
      },
      {
        isWaitlistOffer: { $ne: true },
        awaitingPaymentSince: { $ne: null, $lte: new Date(now - DIRECT_PAYMENT_HOLD_MS) },
      },
    ],
  });
  if (expired.length === 0) return;

  const packIds = [...new Set(expired.map((r) => r.targetId.toString()))];
  const packs = await Pack.find({ _id: { $in: packIds } });
  const packById = {};
  packs.forEach((p) => {
    packById[p._id.toString()] = p;
  });

  for (const registration of expired) {
    const pack = packById[registration.targetId.toString()];
    await Registration.deleteOne({ _id: registration._id });
    await Notification.create({
      userId: registration.userId,
      type: 'payment_hold_expired',
      message: pack
        ? `Se agotó el tiempo para pagar "${pack.name}" y se liberó tu plaza`
        : 'Se agotó el tiempo para completar tu pago y se liberó tu plaza',
      relatedEventId: registration.eventId,
      relatedTargetType: 'pack',
      relatedTargetId: registration.targetId,
    });

    // The hold was blocking its session(s) capacity (see OCCUPYING_STATUSES
    // in registrationController) - letting it expire genuinely frees that
    // spot, so re-run the same cross-pack waitlist promotion a cancellation
    // would trigger.
    if (pack) {
      const sessionIds = relevantSessionIdsForPackRegistration(pack, registration);
      for (const sessionId of sessionIds) {
        await promoteWaitlistForSession(registration.eventId, sessionId);
      }
    }
  }
};

const startPaymentHoldExpiryJob = () => {
  runPaymentHoldExpiry().catch((err) => console.error('Payment hold expiry job failed', err));
  setInterval(() => {
    runPaymentHoldExpiry().catch((err) => console.error('Payment hold expiry job failed', err));
  }, CHECK_INTERVAL_MS);
};

module.exports = { startPaymentHoldExpiryJob, runPaymentHoldExpiry };
