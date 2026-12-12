const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');

const userSchema = new mongoose.Schema({
  email: {
    type: String,
    required: true,
    unique: true,
    lowercase: true,
    trim: true
  },
  password: {
    type: String,
    required: function() {
      // Password is required unless this is a Google-authenticated account
      return !this.googleId;
    }
  },
  googleId: {
    type: String,
    unique: true,
    sparse: true,
    index: true
  },
  firstName: {
    type: String,
    required: true,
    trim: true
  },
  lastName: {
    type: String,
    required: function() {
      // Some Google profiles don't provide family_name (e.g. single-name
      // accounts or certain locales); collect it later in the Profile page.
      return !this.googleId;
    },
    trim: true
  },
  phone: {
    type: String,
    required: function() {
      // Phone is required unless this is a Google-authenticated account
      // (Google doesn't provide phone; collected later via profile/booking gates)
      return !this.googleId;
    },
    trim: true
  },
  dateOfBirth: {
    type: Date
  },
  address: {
    street: { type: String, trim: true },
    apt: { type: String, trim: true },
    city: { type: String, trim: true },
    state: { type: String, trim: true },
    zipCode: { type: String, trim: true }
  },
  userType: {
    type: String,
    enum: ['driver', 'host', 'both'],
    default: 'driver'
  },
  role: {
    type: String,
    enum: ['user', 'admin'],
    default: 'user'
  },
  // Salesperson (admin) who referred/onboarded this host. Set by the owner only,
  // used to total commission days in the owner-only Commissions report. Optional.
  referredBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null
  },
  // Owner-level flag. A super admin cannot be demoted/deactivated by regular
  // admins, and only super admins can promote/demote admins. See utils/superAdmin.js.
  isSuperAdmin: {
    type: Boolean,
    default: false
  },
  accountStatus: {
    type: String,
    // 'archived' = account was deleted at the user's request but the record is
    // intentionally KEPT (greyed out, read-only) so past bookings, rental
    // agreements and license snapshots remain available for legal/insurance.
    enum: ['active', 'deactivated', 'archived'],
    default: 'active'
  },
  deactivatedAt: {
    type: Date
  },
  // Delayed account deletion (admin-reviewed). When a user requests deletion we
  // do NOT erase anything — we flag it here and pause the account, so an admin
  // can review (catch unpaid balances / open incidents) before archiving the
  // record. Additive & optional: default is "not requested", so nothing changes
  // for existing users.
  pendingDeletion: {
    requested: { type: Boolean, default: false },
    requestedAt: { type: Date },
    reason: { type: String }
  },
  // Audit trail for when an admin finalizes (archives) a deletion request.
  // Purely informational — the record itself is retained, never removed.
  archivedAt: {
    type: Date
  },
  archivedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User'
  },
  // Last time this user was active on the site (set by a lightweight heartbeat
  // ping while they're logged in). Admin-only display so staff can see who's
  // around. Purely informational — nothing reads this to gate any flow.
  lastActiveAt: {
    type: Date
  },
  driverLicense: {
    licenseNumber: {
      type: String,
      trim: true
    },
    state: {
      type: String,
      trim: true
    },
    expirationDate: {
      type: Date
    },
    licenseImage: {
      type: String,
      default: ''
    },
    verificationSelfie: {
      type: String,
      default: ''
    },
    verified: {
      type: Boolean,
      default: false
    },
    faceMatchScore: {
      type: Number,
      default: null
    },
    faceVerified: {
      type: Boolean,
      default: false
    },
    licenseNumberMatched: {
      type: Boolean,
      default: false
    },
    // ── ClearDrive (TeqMobility driver vetting) — additive, independent of the
    // fields above. Populated only when the owner turns the verification switch
    // ON and a driver completes the ClearDrive check. Nothing reads these unless
    // that switch is on, so adding them changes no existing behavior.
    clearDriveVerified: {
      type: Boolean,
      default: false
    },
    clearDriveStatus: {
      type: String,
      default: null
    },
    clearDriveApplicantId: {
      type: String,
      default: null
    },
    clearDriveCheckedAt: {
      type: Date,
      default: null
    }
  },
  hostInfo: {
    accountType: {
      type: String,
      enum: ['individual', 'business'],
      default: 'individual'
    },
    legalFirstName: {
      type: String,
      trim: true
    },
    legalLastName: {
      type: String,
      trim: true
    },
    legalAddress: {
      street: { type: String, trim: true },
      city: { type: String, trim: true },
      state: { type: String, trim: true },
      zipCode: { type: String, trim: true }
    },
    taxId: {
      type: String,
      trim: true
    },
    taxIdLast4: {
      type: String,
      trim: true
    },
    taxIdLocked: {
      type: Boolean,
      default: false
    },
    // Audit trail of prior tax IDs. Each time the owner corrects a host's
    // SSN/EIN, the previous value is saved here with who changed it, when, and
    // the documentation reason — so a change is never lost and is traceable.
    taxIdHistory: [{
      taxId: { type: String, trim: true },
      last4: { type: String, trim: true },
      changedAt: { type: Date, default: Date.now },
      changedBy: { type: String, trim: true },
      reason: { type: String, trim: true }
    }],
    businessName: {
      type: String,
      trim: true
    },
    dba: {
      type: String,
      trim: true
    },
    businessAddress: {
      street: { type: String, trim: true },
      city: { type: String, trim: true },
      state: { type: String, trim: true },
      zipCode: { type: String, trim: true }
    },
    displayPreference: {
      type: String,
      enum: ['personal', 'business', 'dba'],
      default: 'personal'
    },
    // Optional per-host insurance rate (per day). When null/undefined, the
    // platform default rate is used. Set by an admin to give a specific host
    // a custom insurance price; applies to all of that host's vehicles.
    customInsuranceRate: {
      type: Number,
      default: null
    },
    // Optional per-host Full Coverage rate (per day). When null/undefined, the
    // standard Full Coverage rate ($33) is used. Set by the owner to give a
    // specific host a negotiated Full Coverage price; applies to that host only.
    customFullCoverageRate: {
      type: Number,
      default: null
    },
    // Insurance coverage type for this host's fleet, passed to TeqMobility's
    // coverage_type when starting on-rent coverage. Admin-only; applies to all
    // of the host's vehicles. Defaults to FULL_COVERAGE (TeqMobility's account
    // default) so behavior is unchanged unless an admin sets LIABILITY.
    coverageType: {
      type: String,
      enum: ['FULL_COVERAGE', 'LIABILITY'],
      default: 'FULL_COVERAGE'
    }
  },
  profileImage: {
    type: String,
    default: ''
  },
  rating: {
    type: Number,
    default: 0
  },
  reviewCount: {
    type: Number,
    default: 0
  },
  // When true, the user has unsubscribed from marketing / broadcast emails.
  // Only affects the admin Broadcast tool — transactional emails (bookings,
  // password resets, account alerts) are always delivered regardless.
  emailOptOut: {
    type: Boolean,
    default: false
  },
  resetPasswordToken: {
    type: String,
    default: null
  },
  resetPasswordExpires: {
    type: Date,
    default: null
  },
  pendingEmail: {
    type: String,
    default: null
  },
  emailVerificationCode: {
    type: String,
    default: null
  },
  emailVerificationExpires: {
    type: Date,
    default: null
  },
  stripeCustomerId: {
    type: String,
    default: null
  },
  // Stripe Connect for hosts to receive payouts
  stripeConnectAccountId: {
    type: String,
    default: null
  },
  stripeConnectOnboardingComplete: {
    type: Boolean,
    default: false
  },
  stripeConnectPayoutsEnabled: {
    type: Boolean,
    default: false
  },
  stripeConnectChargesEnabled: {
    type: Boolean,
    default: false
  },
  // Tracks platform fee penalty owed by host for host-initiated cancellations ($1.50/day)
  cancellationPenaltyBalance: {
    type: Number,
    default: 0
  },
  // Uncollected late-return charges (insurance overage a renter's card couldn't
  // cover). Deducted from the host's payouts, separately from the cancellation
  // penalty above so the two never get confused in reports.
  lateReturnDebtBalance: {
    type: Number,
    default: 0
  },
  integrations: {
    tollspot: {
      active: { type: Boolean, default: false },
      connectedAt: { type: Date, default: null },
      signedUp: { type: Boolean, default: false }
    },
    // GPS Leaders is a referral partner, not a live integration. We only record
    // when a host clicks through to their partner page, so the owner can see
    // interest. This stores nothing from GPS Leaders and shares nothing with them.
    gpsLeaders: {
      clicked: { type: Boolean, default: false },
      firstClickedAt: { type: Date, default: null },
      lastClickedAt: { type: Date, default: null },
      clickCount: { type: Number, default: 0 }
    }
  },
  // Campaign / influencer referral attribution. Set ONCE at signup when a new
  // user arrives via a tagged link (e.g. ?ref=alexprofits from an influencer
  // video). Purely a marketing label so the owner can measure how many signups
  // a campaign produced. Optional and defaults to null — touches NOTHING in
  // bookings, insurance, tolls, Stripe, payouts, or the salesperson `referredBy`
  // field. It only records where a brand-new signup came from.
  campaignReferral: {
    ref: { type: String, default: null, trim: true, maxlength: 60 },
    landedAt: { type: Date, default: null }
  },
  // Tracks the automatic "host integration intro" email sequence. Purely a
  // bookkeeping record so each host gets each intro email at most once, and so
  // the TollSpot intro can fire a few days after the GPS one. Touches nothing in
  // bookings/insurance/tolls/payments — it only prevents duplicate emails.
  //   firstVehicleAt  — when the host listed their FIRST car (sequence anchor)
  //   gpsSentAt       — when the GPS Leaders intro was sent (null = not yet)
  //   tollspotSentAt  — when the TollSpot intro was sent (null = not yet)
  hostIntroEmails: {
    firstVehicleAt: { type: Date, default: null },
    gpsSentAt: { type: Date, default: null },
    tollspotSentAt: { type: Date, default: null }
  },
  // SMS messaging consent for TCPA compliance and Twilio toll-free verification.
  // Granted only when the user explicitly checks the opt-in box at registration.
  // If granted is false, do not send transactional or notification SMS to this user.
  smsConsent: {
    granted: { type: Boolean, default: false },
    grantedAt: { type: Date, default: null },
    ipAddress: { type: String, default: null },
    // Version of the opt-in language the user agreed to, so we can re-prompt if
    // the disclosure ever materially changes.
    version: { type: String, default: null }
  },
  // Host insurance acknowledgment + e-signature captured on the "Become a Host"
  // page when the agreement gate is enabled. Stored as proof that a host accepted
  // the insurance terms (primary-insurance requirement, coverage limits,
  // catastrophic cap) and signed before listing — viewable by an admin.
  hostAgreement: {
    signed: { type: Boolean, default: false },
    signedAt: { type: Date, default: null },
    signature: { type: String, default: '' }, // typed full legal name
    acknowledgedPrimaryInsurance: { type: Boolean, default: false },
    acknowledgedCoverageLimits: { type: Boolean, default: false },
    acknowledgedCatastrophicCap: { type: Boolean, default: false },
    ipAddress: { type: String, default: null },
    // Version of the agreement the host signed, so we can re-prompt if it changes.
    version: { type: String, default: null }
  },
  // Liability-Only coverage consent + e-signature. Captured ONLY for hosts whose
  // hostInfo.coverageType is LIABILITY — recorded proof that the host knowingly
  // accepted liability-only coverage (no physical-damage protection on their own
  // vehicle). The exact agreed wording is snapshotted (agreedText) so each record
  // is self-contained proof. This is PURELY a record: it does not affect bookings,
  // payments, insurance coverage start/stop, or tolls.
  liabilityConsent: {
    consented: { type: Boolean, default: false },
    consentedAt: { type: Date, default: null },
    signature: { type: String, default: '' }, // typed full legal name
    acknowledgedElected: { type: Boolean, default: false },
    acknowledgedNoPhysicalDamage: { type: Boolean, default: false },
    acknowledgedVoluntary: { type: Boolean, default: false },
    ipAddress: { type: String, default: null },
    version: { type: String, default: null },
    // Snapshot of the exact full paragraphs the host agreed to, at signing time.
    agreedText: { type: [String], default: undefined }
  },
  paymentMethods: [{
    nickname: { type: String, trim: true },
    cardBrand: { type: String, trim: true },
    last4: { type: String, trim: true },
    expMonth: { type: Number },
    expYear: { type: Number },
    isDefault: { type: Boolean, default: false },
    stripePaymentMethodId: { type: String, default: null },
    addedAt: { type: Date, default: Date.now }
  }],
  createdAt: {
    type: Date,
    default: Date.now
  }
});

// Hash password before saving
userSchema.pre('save', async function(next) {
  // Skip if no password (Google-only accounts) or password wasn't modified
  if (!this.password) return next();
  if (!this.isNew && !this.isModified('password')) return next();
  this.password = await bcrypt.hash(this.password, 10);
  next();
});

// Compare password method
userSchema.methods.comparePassword = async function(candidatePassword) {
  return await bcrypt.compare(candidatePassword, this.password);
};

// Performance index for password reset token lookup
userSchema.index({ resetPasswordToken: 1, resetPasswordExpires: 1 });

module.exports = mongoose.model('User', userSchema);
