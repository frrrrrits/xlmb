export enum AppState {
  Unauthenticated = 'Unauthenticated',
  OtpPending = 'OtpPending',
  Authenticated = 'Authenticated',
}

export enum DecoyVariant {
  V1 = 'v1',
  V2 = 'v2',
}

export interface AuthStateResponse {
  state: AppState;
  needs_otp: boolean;
  has_refresh: boolean;
  fp_matches: boolean;
  ua_matches: boolean;
  masked_msisdn: string | null;
  otp_hint?: string | null;
  upstream_mode: 'sandbox' | 'live';
  csrf?: string | null;
  session_expires_at?: number | null;
}

export interface AccountProfile {
  number: string;
  masked_number: string;
  subscriber_id: string;
  subscription_type: string;
  balance: number;
  expired_at: string;
  points: number;
  tier: string;
  upstream_mode: 'sandbox' | 'live';
}

export interface QuotaBenefit {
  id: string;
  name: string;
  category: string;
  total_mb: number;
  remaining_mb: number;
  used_mb: number;
  expiry_date: string;
}

export interface ActivePackage {
  id: string;
  name: string;
  group_name: string;
  expired_at: string;
  auto_renew: boolean;
  benefits: QuotaBenefit[];
}

export interface StoreOption {
  option_code: string;
  name: string;
  variant: string;
  quota_label: string;
  validity_days: number;
  price: number;
  token_confirmation: string;
  description: string;
}

export interface StoreFamily {
  family_code: string;
  segment_code: string;
  name: string;
  tagline: string;
  options: StoreOption[];
}

export interface StoreSegment {
  segment_code: string;
  name: string;
  description: string;
}

export interface FamilyCodeEntry {
  name: string;
  family_code: string;
  duplicate_index: number | null;
  duplicate_total: number;
}

export interface FamilyLookupOption extends StoreOption {
  variant_code: string;
  order: number;
  point: number;
}

export interface FamilyLookupVariant {
  variant_code: string;
  name: string;
  options: FamilyLookupOption[];
}

export interface FamilyLookupResponse {
  source: 'live' | 'sandbox';
  family_code: string;
  family_name: string;
  family_type: string;
  payment_for: string;
  price_currency: 'Rp' | 'Poin';
  is_enterprise: boolean;
  migration_type: string;
  variants: FamilyLookupVariant[];
}

export interface BillingInvoice {
  invoice_id: string;
  period: string;
  issued_at: string;
  due_date: string;
  amount: number;
  status: 'Paid' | 'Pending';
  channel: string;
}

export interface FamilyMember {
  slot: number;
  role: 'Owner' | 'Member';
  masked_number: string;
  name: string;
  allocated_gb: number;
  used_gb: number;
  status: 'Active' | 'Invited';
}

export interface FamilyPlanData {
  group_name: string;
  plan_name: string;
  total_shared_gb: number;
  used_shared_gb: number;
  members: FamilyMember[];
}

export interface PurchaseQuote {
  quote_id: string;
  target: {
    option_code: string;
    name: string;
    variant: string;
    price: number;
    token_confirmation_idx: number;
  };
  decoy: {
    enabled: boolean;
    option_code: string | null;
    name: string | null;
    price: number;
    variant: DecoyVariant;
    token_confirmation_idx: number;
  };
  total: number;
  balance_before: number;
  balance_after_estimate: number;
  sufficient_balance: boolean;
  simulate_amount_mismatch: boolean;
  created_at: string;
}

export interface PurchaseRecord {
  id: string;
  quote_id: string;
  account_id: string;
  target_option: string;
  target_name: string;
  decoy_option: string | null;
  decoy_name: string | null;
  decoy_variant: string | null;
  amount_sent: number;
  server_amount: number;
  retried_with_server_amount: boolean;
  balance_before: number;
  balance_after: number;
  status: string;
  raw_response: string;
  created_at: string;
}

export interface SentryStatus {
  running: boolean;
  interval_sec: number;
  row_cap: number;
  sample_count: number;
  last_captured_at: string | null;
  auto_stopped: boolean;
  started_at: string | null;
}

export interface SentrySample {
  id: number;
  captured_at: string;
  total_remaining_mb: number;
  total_used_mb: number;
  quotas: QuotaBenefit[];
}

export interface DeviceInfo {
  id: string;
  ax_fp: string;
  ax_device_id: string;
  user_agent: string;
  manufacturer: string;
  model: string;
  android_release: string;
  generated_at: string;
  is_active: boolean;
  fp_matches_session: boolean;
}

export interface EndpointRow {
  row_number: number;
  verb: string;
  path: string;
  url: string;
  url_kind: string;
  base_url: string;
  modul: string;
  repo: string;
  iface: string;
  method: string;
  dex: string;
  params: string;
  headers: string;
  is_v9_on_v8: boolean;
  is_empty_base: boolean;
  is_wildcard: boolean;
  is_duplicate: boolean;
}
