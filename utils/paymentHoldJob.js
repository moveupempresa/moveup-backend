const Registration = require('../models/Registration');
const Pack = require('../models/Pack');
const Notification = require('../models/Notification');

const CHECK_INTERVAL_MS = 60 * 1000;
const HOLD_DURATION_MS = 15 * 60 * 1000;

// Self-pay packs (see SELF_PAY_TYPES in registrationController) sit at
// 'awaiting_payment' until the student uploads a payment screenshot. That
// hold isn't meant to last forever - the app tells the student they have 15
// minutes (see PaymentScreen's countdown banner), so this releases any
// registration that's still unpaid once that window has passed.
const runPaymentHoldExpiry = async () => {
  const cutoff = new Date(Date.now() - HOLD_DURATION_MS);
  const expired = await Registration.find({
    status: 'awaiting_payment',
    awaitingPaymentSince: { $ne: null, $lte: cutoff },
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
  }
};

const startPaymentHoldExpiryJob = () => {
  runPaymentHoldExpiry().catch((err) => console.error('Payment hold expiry job failed', err));
  setInterval(() => {
    runPaymentHoldExpiry().catch((err) => console.error('Payment hold expiry job failed', err));
  }, CHECK_INTERVAL_MS);
};

module.exports = { startPaymentHoldExpiryJob, runPaymentHoldExpiry };
