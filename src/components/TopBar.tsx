import { Activity, FileText, Ticket, User } from 'lucide-react';
import type { BuyerProfile } from '../types';

export type ActiveTab = 'book' | 'lab' | 'audit';

interface TopBarProps {
  activeTab: ActiveTab;
  onTabChange: (tab: ActiveTab) => void;
  connected: boolean;
  profiles: BuyerProfile[];
  activeProfile: BuyerProfile;
  onProfileChange: (id: string) => void;
  auditCount: number;
  profileSwitchDisabled?: boolean;
}

export function TopBar({
  activeTab,
  onTabChange,
  connected,
  profiles,
  activeProfile,
  onProfileChange,
  auditCount,
  profileSwitchDisabled = false,
}: TopBarProps) {
  return (
    <header className="topbar">
      <div className="topbar-inner">
        <div className="brand">
          <div className="brand-mark" aria-hidden="true">
            SP
          </div>
          <span className="brand-name">Stagepass</span>
          <span className="brand-sub">Primary Box Office</span>
        </div>

        <nav className="nav-tabs" aria-label="Primary navigation">
          <button
            type="button"
            className={`nav-tab ${activeTab === 'book' ? 'active' : ''}`}
            onClick={() => onTabChange('book')}
          >
            <Ticket size={14} />
            <span>Seat Map</span>
          </button>
          <button
            type="button"
            className={`nav-tab ${activeTab === 'lab' ? 'active' : ''}`}
            onClick={() => onTabChange('lab')}
          >
            <Activity size={14} />
            <span>Contention Lab</span>
          </button>
          <button
            type="button"
            className={`nav-tab ${activeTab === 'audit' ? 'active' : ''}`}
            onClick={() => onTabChange('audit')}
          >
            <FileText size={14} />
            <span>Audit Ledger</span>
            {auditCount > 0 && <span className="nav-badge">{auditCount}</span>}
          </button>
        </nav>

        <div className="topbar-right">
          <div
            className="live-pill"
            title={connected ? 'Connected to live Server-Sent Events stream' : 'Reconnecting to live stream…'}
          >
            <span className={`live-dot ${connected ? '' : 'offline'}`} />
            <span>{connected ? 'LIVE SYNC' : 'RECONNECTING'}</span>
          </div>

          <label className="profile-switch" title="Switch buyer identity to test multi-user seat contention">
            <User size={13} color="#534f46" />
            <select
              aria-label="Active buyer session"
              value={activeProfile.id}
              disabled={profileSwitchDisabled}
              onChange={(e) => onProfileChange(e.target.value)}
            >
              {profiles.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label}
                </option>
              ))}
            </select>
          </label>
        </div>
      </div>
    </header>
  );
}
