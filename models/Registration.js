const mongoose = require('mongoose');

const TARGET_TYPES = ['session', 'pack'];
const STATUSES = ['confirmed', 'waitlisted', 'pending', 'awaiting_payment'];

const registrationSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    eventId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Event',
      required: true,
    },
    targetType: { type: String, enum: TARGET_TYPES, required: true },
    targetId: {
      type: mongoose.Schema.Types.ObjectId,
      required: true,
    },
    status: { type: String, enum: STATUSES, default: 'confirmed', required: true },
    // Collected at signup time when the event's organizer has turned on
    // Event.requiresPhoneNumber - kept per-registration rather than only on
    // the user's account, since it's specific to how to reach them for it.
    phone: { type: String, default: null, trim: true },
    // When this registration last entered 'awaiting_payment' - paymentHoldJob
    // deletes the hold if it's still unpaid once the window for it (see
    // isWaitlistOffer below) has passed. Cleared once the registration moves
    // away from 'awaiting_payment'.
    awaitingPaymentSince: { type: Date, default: null },
    // True when this 'awaiting_payment'/'pending' hold was handed out by
    // promoteWaitlistForSession (a spot that freed up while this user was
    // waitlisted), as opposed to a direct signup. Waitlisted users get a
    // longer window to notice the notification and act (2h vs 15min) - see
    // WAITLIST_PAYMENT_HOLD_MS in registrationController.
    isWaitlistOffer: { type: Boolean, default: false },
    selectedSessionIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Session' }],
    hasPaid: { type: Boolean, default: false },
    // Screenshot the student uploads as proof of a Bizum payment. Uploading
    // it is what confirms the registration - the organizer can view it to
    // verify, but doesn't have to act on it for the student to attend.
    paymentProofUrl: { type: String, default: null },
    attendedSessionIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Session' }],
  },
  {
    timestamps: { createdAt: 'createdAt', updatedAt: 'updatedAt' },
    toJSON: {
      virtuals: true,
      versionKey: false,
      transform: (_doc, ret) => {
        ret.id = ret._id.toString();
        ret.userId = ret.userId.toString();
        ret.eventId = ret.eventId.toString();
        ret.targetId = ret.targetId.toString();
        ret.selectedSessionIds = (ret.selectedSessionIds || []).map((id) => id.toString());
        ret.attendedSessionIds = (ret.attendedSessionIds || []).map((id) => id.toString());
        delete ret._id;
        return ret;
      },
    },
  }
);

registrationSchema.index({ userId: 1, targetType: 1, targetId: 1 }, { unique: true });

const Registration = mongoose.model('Registration', registrationSchema);

module.exports = Registration;
module.exports.TARGET_TYPES = TARGET_TYPES;
module.exports.STATUSES = STATUSES;
