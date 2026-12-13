// How long an 'awaiting_payment' hold survives unpaid before paymentHoldJob
// releases it. A direct signup gets a short window since the student is
// already in the app acting on it; a spot offered from the waitlist (see
// Registration.isWaitlistOffer) gets much longer, since the student only
// finds out about it from a notification they might not see right away.
// Shared by registrationController (sets the hold, exposes the deadline to
// the client), eventController (serializes that deadline) and
// paymentHoldJob (enforces it) - kept standalone to avoid a require cycle
// between the two controllers.
const DIRECT_PAYMENT_HOLD_MS = 15 * 60 * 1000;
const WAITLIST_PAYMENT_HOLD_MS = 2 * 60 * 60 * 1000;

module.exports = { DIRECT_PAYMENT_HOLD_MS, WAITLIST_PAYMENT_HOLD_MS };
