import type { ReactNode } from 'react';
import { NavLink } from 'react-router-dom';
import { APP_NAME, APP_NAME_KO, APP_VERSION } from '@shared/version';
import { useWebIntercom } from '../lib/intercom';
import { UpdateBanner } from './Update';

export function TopBar({ children }: { children?: ReactNode }) {
  // 인터컴은 화면을 옮겨도 계속 켜져 있으므로 어느 화면에서든 상태를 보여 준다
  const [ic] = useWebIntercom();
  return (
    <header className="topbar">
      <h1>
        📹 {APP_NAME} <span style={{ fontWeight: 500 }}>{APP_NAME_KO}</span>{' '}
        <small className="muted mono" style={{ fontWeight: 400, fontSize: 11 }}>v{APP_VERSION}</small>
      </h1>
      <nav>
        <NavLink to="/" end>
          홈
        </NavLink>
        <NavLink to="/director">디렉터</NavLink>
        <NavLink to="/editor">에디터</NavLink>
        <NavLink to="/conti">콘티 초안</NavLink>
        <NavLink to="/stageplot">배치도</NavLink>
        <NavLink to="/devices">장비 연결</NavLink>
        <NavLink to="/intercom" className={ic.running ? (ic.talking ? 'ic-nav talking' : 'ic-nav on') : undefined}>
          {ic.running ? (ic.talking ? '🎙 인터컴' : '🎧 인터컴') : '인터컴'}
        </NavLink>
      </nav>
      <div className="spacer" />
      {children}
      {/* 캠큐 PC 업데이트 알림 (상단바 아래 한 줄, 행사 진행 중에는 숨김) */}
      <UpdateBanner />
    </header>
  );
}
