// 홈 화면: 지금 연결된 카메라맨 폰 목록 + 앱·화면 버전 (옛 버전이면 업데이트 안내)
import { compareVersions } from '@shared/update';
import { APP_VERSION } from '@shared/version';
import { cameraColor } from '../lib/format';
import { useShow } from '../lib/useShow';
import { clientVersionLabel, outdated } from './StatusBadges';

/** 앱이 스스로 업데이트할 수 있는 버전인가 (0.1.7 앱부터) */
const selfUpdates = (app: string | null) => !!app && compareVersions(app, '0.1.7') >= 0;

export function PhoneVersions() {
  const { connected, clients } = useShow('viewer');
  const cams = clients.filter((c) => c.role === 'cam' && c.camera).sort((a, b) => a.camera! - b.camera! || a.id - b.id);
  return (
    <div className="phone-versions">
      <h3>
        지금 연결된 폰 <span className="muted">(캠큐 PC v{APP_VERSION})</span>
      </h3>
      {!connected ? (
        <p className="muted">서버 연결 중…</p>
      ) : cams.length === 0 ? (
        <p className="muted">연결된 카메라맨 폰이 없습니다.</p>
      ) : (
        <table>
          <tbody>
            {cams.map((c) => {
              const o = outdated(c);
              const unknown = !c.app && !c.web;
              return (
                <tr key={c.id}>
                  <td>
                    <span className="cam-chip" style={{ background: cameraColor(c.camera!) }}>
                      {c.camera}
                    </span>
                  </td>
                  <td className="mono">{clientVersionLabel(c)}</td>
                  <td>
                    {o === 'app' || unknown ? (
                      <span className="phone-old">
                        ⚠ 앱 업데이트 필요 —{' '}
                        {selfUpdates(c.app) ? '폰 큐 화면 아래 [설치]' : '이 앱은 자동 설치가 없어 위 QR 로 한 번 새로 설치'}
                      </span>
                    ) : o === 'web' ? (
                      <span className="phone-old">화면이 옛 버전 (v{c.web}) — 행사 중이 아니면 저절로 새로고침</span>
                    ) : (
                      <span className="phone-ok">✓ 최신</span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </div>
  );
}
