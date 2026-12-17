const mongoose = require('mongoose');
const { EVENT_TYPES, LOCATION_TYPES, VISIBILITIES } = require('./Event');
const { CURRENCIES, PAYMENT_TYPES, PACK_TYPES, APPROVAL_MODES } = require('./Pack');

// A template has no dates and no cover/terms file - those are the parts of
// an event that genuinely change between occurrences, so re-using a
// template always starts from a blank cover and blank dates.
const sessionTemplateSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    isUnlimitedCapacity: { type: Boolean, default: false },
    capacity: { type: Number, default: null },
    // Set only when this session came from "Horario recurrente" - lets
    // re-using the template pre-fill that weekly rule instead of asking the
    // organizer to re-date every generated session one by one.
    weekday: { type: Number, min: 1, max: 7, default: null },
    startTimeMinutes: { type: Number, min: 0, max: 1439, default: null },
    endTimeMinutes: { type: Number, min: 0, max: 1439, default: null },
  },
  { _id: true }
);

const packTemplateSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    price: { type: mongoose.Schema.Types.Decimal128, required: true },
    currency: { type: String, enum: CURRENCIES, default: 'EUR', required: true },
    paymentType: { type: String, enum: PAYMENT_TYPES, required: true },
    paymentDetails: { type: String, default: null, trim: true, maxlength: 300 },
    bizumConcept: { type: String, default: null, trim: true, maxlength: 140 },
    packType: { type: String, enum: PACK_TYPES, required: true },
    approvalMode: { type: String, enum: APPROVAL_MODES, required: true },
    maxSelectableSessions: { type: Number, default: null },
    // Positions within this template's own sessionTemplates array - a
    // template's sessions aren't real Session documents, so there are no
    // ids to reference yet.
    sessionIndexes: { type: [Number], default: [] },
  },
  { _id: true }
);

const eventTemplateSchema = new mongoose.Schema(
  {
    ownerUserId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    name: { type: String, required: true, trim: true },
    title: { type: String, required: true, trim: true },
    description: { type: String, trim: true, default: '' },
    style: { type: [String], default: [] },
    eventType: { type: String, enum: EVENT_TYPES, default: 'special_event' },
    customEventType: { type: String, default: null, trim: true },
    city: { type: String, trim: true, default: '' },
    country: { type: String, trim: true, default: '' },
    locationType: { type: String, enum: LOCATION_TYPES, default: 'presential' },
    visibility: { type: String, enum: VISIBILITIES, default: 'public' },
    reservationEnabled: { type: Boolean, default: false },
    requiresPhoneNumber: { type: Boolean, default: false },
    // Whether the event required a terms PDF - not the file itself, since
    // that file is deleted along with the original event (see deleteEvent).
    requiresTerms: { type: Boolean, default: false },
    sessionTemplates: { type: [sessionTemplateSchema], default: [] },
    packTemplates: { type: [packTemplateSchema], default: [] },
  },
  {
    timestamps: { createdAt: 'createdAt', updatedAt: 'updatedAt' },
    toJSON: {
      virtuals: true,
      versionKey: false,
      transform: (_doc, ret) => {
        ret.id = ret._id.toString();
        ret.ownerUserId = ret.ownerUserId.toString();
        delete ret._id;
        ret.sessionTemplates = ret.sessionTemplates.map((s) => {
          const session = { ...s, id: s._id.toString() };
          delete session._id;
          return session;
        });
        ret.packTemplates = ret.packTemplates.map((p) => {
          const pack = { ...p, id: p._id.toString(), price: parseFloat(p.price.toString()) };
          delete pack._id;
          return pack;
        });
        return ret;
      },
    },
  }
);

const EventTemplate = mongoose.model('EventTemplate', eventTemplateSchema);

module.exports = EventTemplate;
