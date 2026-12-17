const express = require('express');
const User = require('../models/User');
const Notification = require('../models/Notification');
const requireAuth = require('../middleware/requireAuth');
const {
  getCurrentSession,
  searchProfiles,
  changeUsername,
  changePhone,
  changeFavoriteStyles,
  changeNotificationPreferences,
  requestEmailChange,
  confirmEmailChange,
  deleteAccount,
  registerDeviceToken,
  unregisterDeviceToken,
} = require('../controllers/userController');
const {
  followUser,
  unfollowUser,
  getMyFollowing,
  getMyFollowers,
} = require('../controllers/followController');
const {
  addFavorite,
  removeFavorite,
  getMyFavorites,
} = require('../controllers/favoriteController');
const {
  getMyReservations,
  getMyCancelledReservations,
  getMyPendingRequests,
} = require('../controllers/registrationController');
const {
  getMyCalendarNotes,
  setCalendarNote,
  deleteCalendarNote,
} = require('../controllers/calendarNoteController');
const userRateLimit = require('../middleware/userRateLimit');
const passwordResetRateLimit = require('../middleware/passwordResetRateLimit');

const router = express.Router();

router.use(requireAuth);

const IBAN_REGEX = /^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/;

router.post('/upgrade-to-pro', userRateLimit, async (req, res) => {
  const accountHolderName = (req.body?.accountHolderName || '').trim();
  const iban = (req.body?.iban || '').replace(/\s+/g, '').toUpperCase();

  if (!accountHolderName) {
    return res.status(400).json({ message: 'El nombre del titular es obligatorio' });
  }
  if (!IBAN_REGEX.test(iban)) {
    return res.status(400).json({ message: 'El IBAN no es válido' });
  }

  const user = await User.findByIdAndUpdate(
    req.userId,
    {
      subscriptionPlan: 'pro',
      billingAccountHolder: accountHolderName,
      billingIban: iban,
    },
    { new: true, returnDocument: 'after' }
  );
  if (!user) return res.status(404).json({ message: 'Usuario no encontrado' });

  if (!user.phone) {
    await Notification.create({
      userId: user.id,
      type: 'phone_number_required',
      message: 'Añade tu número de teléfono en Información de cuenta',
    });
  }

  return res.status(200).json({ user: user.toJSON() });
});

router.post('/downgrade-to-free', userRateLimit, async (req, res) => {
  const user = await User.findByIdAndUpdate(
    req.userId,
    { subscriptionPlan: 'free' },
    { new: true, returnDocument: 'after' }
  );
  if (!user) return res.status(404).json({ message: 'Usuario no encontrado' });
  return res.status(200).json({ user: user.toJSON() });
});

router.get('/search', searchProfiles);
router.get('/me', getCurrentSession);
router.get('/me/reservations', getMyReservations);
router.get('/me/cancelled-reservations', getMyCancelledReservations);
router.get('/me/pending-requests', getMyPendingRequests);
router.get('/me/following', getMyFollowing);
router.get('/me/followers', getMyFollowers);
router.get('/me/favorites', getMyFavorites);
router.get('/me/calendar-notes', getMyCalendarNotes);
router.put('/me/calendar-notes/:date', setCalendarNote);
router.delete('/me/calendar-notes/:date', deleteCalendarNote);
router.patch('/me/username', userRateLimit, changeUsername);
router.patch('/me/phone', userRateLimit, changePhone);
router.patch('/me/favorite-styles', userRateLimit, changeFavoriteStyles);
router.patch('/me/notification-preferences', userRateLimit, changeNotificationPreferences);
router.post('/me/request-email-change', passwordResetRateLimit, requestEmailChange);
router.post('/me/confirm-email-change', passwordResetRateLimit, confirmEmailChange);
router.delete('/me', userRateLimit, deleteAccount);
router.put('/me/device-token', registerDeviceToken);
router.delete('/me/device-token', unregisterDeviceToken);
router.post('/:userId/follow', userRateLimit, followUser);
router.delete('/:userId/follow', userRateLimit, unfollowUser);
router.post('/:userId/favorite', userRateLimit, addFavorite);
router.delete('/:userId/favorite', userRateLimit, removeFavorite);

module.exports = router;
