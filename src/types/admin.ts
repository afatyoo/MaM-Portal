export interface AdminUser {
  username: string;
  created_at: string;
}

export interface LogEntry {
  timestamp: string;
  email: string;
  domain: string;
  server_key: string;
  result: 'ok' | 'fail';
  ip: string;
  ms: number;
  ua?: string;
}

export interface Stats {
  total: number;
  ok: number;
  fail: number;
  last24_total: number;
  last24_ok: number;
  last24_fail: number;
  byServer: Record<string, number>;
  byDomain: Record<string, number>;
}

export interface AuthState {
  isLoading: boolean;
  isAuthenticated: boolean;
  username: string | null;
}

export interface ZimbraServer {
  key: string;
  name: string;
  server: string;
  domains: string[];
  preauthkey_masked?: string;
  soap_path: string;
  preauth_path: string;
  ca_file?: string;
  insecure_tls: boolean;
}

export interface ZimbraServerFormData {
  key: string;
  name: string;
  server: string;
  domains: string[];
  preauthkey: string;
  soap_path: string;
  preauth_path: string;
  ca_file?: string;
  insecure_tls: boolean;
}

export interface TestConnectionResult {
  ok: boolean;
  error?: string;
  details?: {
    soap: string;
    tls: string;
    status: number;
  };
}

export interface MailListener {
  name: string;
  port: number;
  listening: boolean;
  error: string;
}

export interface MailCacheStats {
  enabled: boolean;
  file: string;
  entries: number;
  hits: number;
  misses: number;
  hit_rate: number;
  saves: number;
  dropped: number;
  ttl_days: number;
  max_entries: number;
  last_saved_at: string | null;
  error: string;
}

export interface MailStatus {
  enabled: boolean;
  hostname?: string;
  started_at: string | null;
  listeners: MailListener[];
  connections: number;
  limits: Record<string, number | boolean>;
  cache: MailCacheStats | null;
}

export type BrandingAssetKind = 'logo' | 'favicon' | 'background';

export interface BrandingSettings {
  title: string;
  heading: string;
  subtitle: string;
  logoText: string;
  footerText: string;
  primaryFrom: string;
  primaryTo: string;
  defaultTheme: 'dark' | 'light';
  layout: 'left' | 'center' | 'right';
  backgroundColor: string;
  backgroundOverlay: number;
  linkText: string;
  linkUrl: string;
}

export interface BrandingState {
  settings: BrandingSettings;
  assets: Record<BrandingAssetKind, { url: string; size: number; type: string } | null>;
  defaults: BrandingSettings;
  limits: Record<BrandingAssetKind, { max_kb: number; types: string[] }>;
}

export interface CertInfo {
  subject: string;
  names: string[];
  validTo: string;
  daysLeft: number | null;
  error: string;
}

export interface HostEntry {
  key: string;
  names: string[];
  tls_cert_file: string;
  cert: CertInfo | null;
  branding: string;
  allowed_domains: string[];
}

export interface HostsState {
  default: { tls_cert_file: string; cert: CertInfo | null };
  hosts: HostEntry[];
  profiles: string[];
}
