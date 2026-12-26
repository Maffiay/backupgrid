import crypto from 'node:crypto';

/**
 * Embedded ECDSA P-256 (ES256) PUBLIC key ONLY.
 * Private signing keys NEVER reside in the public repository.
 * Verification is 100% offline with zero network calls or telemetry.
 */
export const BACKUPGRID_PUBLIC_KEY_PEM = `-----BEGIN PUBLIC KEY-----
MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEcw5MDzOop6ClRdSDobHCguDKoMQQ
HNheVXV1VJIXYIRGastv2apvK9NWP/Vcs8tvcBSNF5LVZdHnvxaTRMRy9g==
-----END PUBLIC KEY-----`;

export const PRO_FEATURES = {
  multi_client: 'Multi-Client / Multi-Tenant Workspaces',
  whitelabel: 'White-Label MSP Branding & Custom Logo',
  compliance_reports: 'Executive Monthly RPO/SLA Compliance Dossier Export',
  restore_drills: 'Backup Restore-Drill Verification Ledger & Expiry Alerts',
  custom_parsers: 'Custom Vendor Email/Log Regex Parser Studio',
  multi_channel_alerts: 'Multi-Channel Escalation Routing (Slack/Discord/Teams/ntfy)'
};

export function verifyOfflineLicense(token, publicKeyPem = BACKUPGRID_PUBLIC_KEY_PEM) {
  const raw = String(token || '').trim();
  if (!raw) {
    return {
      active: false,
      tier: 'community',
      label: 'Community Core (MIT)',
      reason: 'No license key configured',
      features: []
    };
  }

  const parts = raw.split('.');
  if (parts.length !== 3 || parts[0] !== 'BGPRO1') {
    return {
      active: false,
      tier: 'community',
      label: 'Community Core (MIT)',
      reason: 'Malformed license key prefix (expected BGPRO1.<payload>.<signature>)',
      features: []
    };
  }

  const signingInput = `${parts[0]}.${parts[1]}`;
  let sig;
  try {
    sig = Buffer.from(parts[2], 'base64url');
    if (sig.length !== 64) {
      return {
        active: false,
        tier: 'community',
        label: 'Community Core (MIT)',
        reason: 'Invalid ES256 signature length',
        features: []
      };
    }
  } catch {
    return {
      active: false,
      tier: 'community',
      label: 'Community Core (MIT)',
      reason: 'Invalid base64url signature encoding',
      features: []
    };
  }

  let verified = false;
  try {
    verified = crypto.verify(
      'sha256',
      Buffer.from(signingInput, 'utf8'),
      { key: publicKeyPem, dsaEncoding: 'ieee-p1363' },
      sig
    );
  } catch {
    verified = false;
  }

  if (!verified) {
    return {
      active: false,
      tier: 'community',
      label: 'Community Core (MIT)',
      reason: 'Cryptographic ES256 signature verification failed',
      features: []
    };
  }

  let payload;
  try {
    payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    return {
      active: false,
      tier: 'community',
      label: 'Community Core (MIT)',
      reason: 'Corrupted license payload JSON',
      features: []
    };
  }

  if (!payload || payload.product !== 'backupgrid-pro' || !payload.kid) {
    return {
      active: false,
      tier: 'community',
      label: 'Community Core (MIT)',
      reason: 'License token is not issued for BackupGrid Pro',
      features: []
    };
  }

  if (payload.expiresAt) {
    const expMs = Date.parse(payload.expiresAt);
    if (Number.isFinite(expMs) && Date.now() > expMs) {
      return {
        active: false,
        tier: 'community',
        label: 'Community Core (MIT)',
        reason: `License expired at ${payload.expiresAt}`,
        features: []
      };
    }
  }

  const features = Array.isArray(payload.features) && payload.features.length > 0
    ? payload.features
    : Object.keys(PRO_FEATURES);

  return {
    active: true,
    verifiedOffline: true,
    algorithm: 'ES256 (ECDSA P-256 / SHA-256)',
    kid: payload.kid,
    tier: payload.tier || 'solo',
    label: payload.label || (payload.tier === 'msp' ? 'MSP / Agency Lifetime' : 'Homelab / Solo Lifetime'),
    org: payload.org || null,
    maxClients: typeof payload.maxClients === 'number' ? payload.maxClients : (payload.tier === 'msp' ? 0 : 10),
    issuedAt: payload.issuedAt || null,
    expiresAt: payload.expiresAt || null,
    features
  };
}

export function hasProFeature(licenseState, featureKey) {
  return Boolean(licenseState && licenseState.active && Array.isArray(licenseState.features) && licenseState.features.includes(featureKey));
}

export function proGateError(featureKey) {
  return {
    error: 'PRO_LICENSE_REQUIRED',
    feature: featureKey,
    featureName: PRO_FEATURES[featureKey] || featureKey,
    message: `${PRO_FEATURES[featureKey] || featureKey} requires a one-time BackupGrid Pro offline license (ES256, zero phone-home). Community Core stays unlimited for single-workspace backup monitoring.`
  };
}
