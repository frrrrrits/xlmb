import { useCallback, useEffect, useState } from 'react';
import { HomeView } from './components/HomeView';
import { BuyView } from './components/BuyView';
import { HistoryView } from './components/HistoryView';
import { LoginView } from './components/LoginView';
import { SettingsView, type SettingsSubTab } from './components/SettingsView';
import { ApiError, apiRequest, clearSessionCredentials } from './lib/api';
import type {
  AccountProfile,
  ActivePackage,
  AuthState,
  NavTab,
  PurchaseRecord,
} from './types';

export default function App() {
  const [authState, setAuthState] = useState<AuthState | null>(null);
  const [activeTab, setActiveTab] = useState<NavTab>('home');
  const [settingsSubTab, setSettingsSubTab] = useState<SettingsSubTab>('device');

  const [profile, setProfile] = useState<AccountProfile | null>(null);
  const [packages, setPackages] = useState<ActivePackage[]>([]);
  const [purchases, setPurchases] = useState<PurchaseRecord[]>([]);
  const [loadingData, setLoadingData] = useState(false);

  const loadAuthState = useCallback(async () => {
    const res = await apiRequest<AuthState>('/api/auth/state');
    setAuthState(res);
    return res;
  }, []);

  const loadAccountData = useCallback(async () => {
    setLoadingData(true);
    try {
      const [meRes, pkgRes, histRes] = await Promise.all([
        apiRequest<AccountProfile>('/api/me'),
        apiRequest<{ packages: ActivePackage[] }>('/api/packages'),
        apiRequest<{ purchases: PurchaseRecord[] }>('/api/purchase/history'),
      ]);
      setProfile(meRes);
      setPackages(pkgRes.packages);
      setPurchases(histRes.purchases);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        clearSessionCredentials();
        await loadAuthState();
      }
    } finally {
      setLoadingData(false);
    }
  }, [loadAuthState]);

  useEffect(() => {
    loadAuthState()
      .then((state) => {
        if (state.state === 'Authenticated') {
          return loadAccountData();
        }
      })
      .catch(() => {});
  }, [loadAuthState, loadAccountData]);

  async function handleAuthenticated() {
    const next = await loadAuthState();
    if (next.state === 'Authenticated') {
      setActiveTab('home');
      await loadAccountData();
    }
  }

  async function handleLogout() {
    try {
      await apiRequest('/api/auth/logout', { method: 'POST' });
    } catch {
      // clear locally even if request fails
    }
    clearSessionCredentials();
    setProfile(null);
    setPackages([]);
    setPurchases([]);
    await loadAuthState();
  }

  async function handleForgetAccount() {
    try {
      await apiRequest('/api/auth/forget-account', { method: 'POST' });
    } catch {
      // clear locally even if request fails
    }
    clearSessionCredentials();
    setProfile(null);
    setPackages([]);
    setPurchases([]);
    await loadAuthState();
  }

  async function handleSessionInvalidated() {
    clearSessionCredentials();
    setProfile(null);
    setPackages([]);
    setPurchases([]);
    await loadAuthState();
  }

  if (!authState) {
    return (
      <div className="min-h-screen chrome-canvas flex items-center justify-center text-sm text-[#8d97a6]">
        Memuat status sesi...
      </div>
    );
  }

  if (authState.state !== 'Authenticated') {
    return (
      <LoginView
        authState={authState}
        onAuthenticated={handleAuthenticated}
        onRefreshState={async () => {
          await loadAuthState();
        }}
      />
    );
  }

  const navItems: Array<{ id: NavTab; label: string }> = [
    { id: 'home', label: 'Beranda' },
    { id: 'buy', label: 'Beli' },
    { id: 'history', label: 'Riwayat' },
    { id: 'settings', label: 'Pengaturan' },
  ];

  return (
    <div className="min-h-screen chrome-canvas flex flex-col text-[#e6eaf0]">
      {/* Strict 3-zone Top Bar Contract */}
      <header className="sticky top-0 z-20 h-16 chrome-header px-6 lg:px-10 flex items-center justify-between gap-8">
        {/* Zone 1: Single text wordmark */}
        <button
          type="button"
          onClick={() => setActiveTab('home')}
          className="text-lg font-bold tracking-tight text-[#f1f4f8] hover:text-white transition-colors whitespace-nowrap shrink-0"
        >
          me-web
        </button>

        {/* Zone 2: Clean single-line typography nav links */}
        <nav className="flex items-center gap-6 overflow-x-auto" aria-label="Navigasi utama">
          {navItems.map((item) => {
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setActiveTab(item.id)}
                className={`text-sm font-medium whitespace-nowrap shrink-0 pb-0.5 border-b-2 transition-colors ${
                  active
                    ? 'text-[#f1f4f8] border-[#d8dee6]'
                    : 'text-[#8d97a6] border-transparent hover:text-[#dce2ea]'
                }`}
              >
                {item.label}
              </button>
            );
          })}
        </nav>

        {/* Zone 3: Single primary action */}
        <button
          type="button"
          onClick={() => setActiveTab('buy')}
          className="hidden sm:inline-flex items-center px-4 py-2 text-xs font-semibold rounded-md chrome-btn-primary transition-colors whitespace-nowrap shrink-0"
        >
          Beli Paket
        </button>
      </header>

      <main className="flex-1 w-full max-w-6xl mx-auto px-6 lg:px-10 py-8">
        {activeTab === 'home' && (
          <HomeView
            profile={profile}
            packages={packages}
            loading={loadingData}
            onRefresh={loadAccountData}
            onNavigate={(tab) => setActiveTab(tab)}
            onOpenSentry={() => {
              setSettingsSubTab('sentry');
              setActiveTab('settings');
            }}
          />
        )}

        {activeTab === 'buy' && (
          <BuyView
            profile={profile}
            onPurchased={loadAccountData}
            onOpenHistory={() => {
              loadAccountData();
              setActiveTab('history');
            }}
          />
        )}

        {activeTab === 'history' && (
          <HistoryView purchases={purchases} onRefresh={loadAccountData} />
        )}

        {activeTab === 'settings' && (
          <SettingsView
            initialTab={settingsSubTab}
            onLogout={handleLogout}
            onForgetAccount={handleForgetAccount}
            onSessionInvalidated={handleSessionInvalidated}
          />
        )}
      </main>
    </div>
  );
}
