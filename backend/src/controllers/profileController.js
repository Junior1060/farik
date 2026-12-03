const bcrypt = require('bcryptjs');
const { z } = require('zod');
const { isValidTimeZone } = require('../services/payments/dates');
const prisma = require('../lib/prisma');
const { PASSWORD_MIN_LENGTH } = require('./authController');

const landlordUpdateSchema = z.object({
  firstName: z.string().min(1).optional(),
  lastName: z.string().min(1).optional(),
  phone: z.string().optional(),
  companyName: z.string().optional(),
  // IANA zone ("America/Regina"). The payment assistant reads "today" and
  // "yesterday" in this zone.
  timezone: z.string().max(64).refine(isValidTimeZone, { message: 'Unknown time zone' }).optional(),
});

const tenantUpdateSchema = z.object({
  firstName: z.string().min(1).optional(),
  lastName: z.string().min(1).optional(),
  phone: z.string().optional(),
});

// Same floor as signup (authController.PASSWORD_MIN_LENGTH); a password change must
// not be a way to end up with a weaker password than registration allows.
const passwordSchema = z.object({
  currentPassword: z.string().min(1),
  newPassword: z.string().min(PASSWORD_MIN_LENGTH, `Password must be at least ${PASSWORD_MIN_LENGTH} characters.`).max(128),
});

const getProfile = async (req, res, next) => {
  try {
    const profile = req.user.role === 'LANDLORD' ? req.user.landlordProfile : req.user.tenantProfile;
    res.json({
      user: {
        id: req.user.id,
        email: req.user.email,
        role: req.user.role,
        profile,
      },
    });
  } catch (err) {
    next(err);
  }
};

const updateProfile = async (req, res, next) => {
  try {
    let profile;

    if (req.user.role === 'LANDLORD') {
      const data = landlordUpdateSchema.parse(req.body);
      profile = await prisma.landlordProfile.update({
        where: { userId: req.user.id },
        data,
      });
    } else {
      const data = tenantUpdateSchema.parse(req.body);
      profile = await prisma.tenantProfile.update({
        where: { userId: req.user.id },
        data,
      });
    }

    res.json({ profile });
  } catch (err) {
    next(err);
  }
};

const changePassword = async (req, res, next) => {
  try {
    const { currentPassword, newPassword } = passwordSchema.parse(req.body);

    const valid = await bcrypt.compare(currentPassword, req.user.password);
    if (!valid) return res.status(400).json({ error: 'Current password is incorrect.' });

    const hashed = await bcrypt.hash(newPassword, 10);
    await prisma.user.update({ where: { id: req.user.id }, data: { password: hashed } });

    res.json({ message: 'Password updated successfully.' });
  } catch (err) {
    next(err);
  }
};

// GET /api/profile/messaging — the number tenants can text, or null.
//
// Deliberately gated on SMS_PROVIDER === 'twilio', not merely on the number
// being present: services/sms/smsProvider.js only loads the Twilio adapter
// under that flag, so a stray TWILIO_FROM_NUMBER would otherwise advertise a
// number that receives nothing. Never falls back to a placeholder — null is the
// only representation of "not configured", and clients must render it as such.
const getMessagingConfig = async (req, res, next) => {
  try {
    const usingTwilio = process.env.SMS_PROVIDER === 'twilio';
    const number = (usingTwilio && process.env.TWILIO_FROM_NUMBER) || null;
    res.json({ messagingNumber: number, provider: number ? 'twilio' : null });
  } catch (err) {
    next(err);
  }
};

// PUT /api/profile/sms-consent — a tenant granting or withdrawing SMS consent for
// themselves. This is the only place consent can be set without a text message, and
// it is deliberately self-service: a landlord cannot call it on a tenant's behalf.
//
// Withdrawal is recorded as an opt-out (not merely smsConsent = false) so it flows
// through the same optOutGuard choke point that STOP does, and one rule covers both.
const setSmsConsent = async (req, res, next) => {
  try {
    const { granted } = z.object({ granted: z.boolean() }).parse(req.body);
    const profile = req.user.tenantProfile;

    if (granted && !profile.phone) {
      return res.status(400).json({ error: 'Add a mobile number to your profile before turning on text messages.' });
    }

    const updated = await prisma.tenantProfile.update({
      where: { userId: req.user.id },
      data: granted
        ? { smsConsent: true, smsConsentAt: new Date(), smsConsentSource: 'TENANT_PORTAL', smsOptOutAt: null }
        : { smsConsent: false, smsOptOutAt: new Date() },
    });

    res.json({ profile: updated });
  } catch (err) {
    next(err);
  }
};

module.exports = { getProfile, updateProfile, changePassword, getMessagingConfig, setSmsConsent };
