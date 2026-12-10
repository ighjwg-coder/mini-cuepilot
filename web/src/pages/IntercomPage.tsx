// 인터컴 화면 (/intercom)
//  - 캠큐 PC 브라우저(localhost): 방송실 마이크·스피커로 말하고 듣기 (스트림덱 · 소리 감지)
//  - 다른 PC 브라우저(http://IP): 듣기만 (브라우저가 마이크를 막음)
//  - 안드로이드 앱의 "방송실" 화면: 앱의 네이티브 오디오(블루투스 이어폰)로
import { useEffect } from 'react';
import { AppUpdateBar, useReloadOnServerUpdate } from '../components/AppUpdate';
import { IntercomAppPanel, IntercomPcPanel } from '../components/Intercom';
import { TopBar } from '../components/TopBar';
import { canIntercom } from '../lib/appBridge';
import { isStandby } from '@shared/engine';
import { useShow } from '../lib/useShow';

export function IntercomPage() {
  const show = useShow('viewer');
  const inApp = canIntercom();
  // 행사 진행 중에는 새로고침·앱 업데이트 알림을 미룸 (인터컴이 끊기지 않게)
  const idle = !show.snapshot || isStandby(show.snapshot.state);
  useReloadOnServerUpdate(show.server, idle);
  useEffect(() => {
    document.title = '인터컴 · CamCue';
  }, []);

  if (inApp) {
    return (
      <div className="ic-page app">
        {!show.connected && <div className="ic-warn">캠큐 서버 연결 끊김 — 다시 연결하는 중…</div>}
        <IntercomAppPanel status={show.intercom} />
        <AppUpdateBar server={show.server} idle={idle} />
      </div>
    );
  }
  return (
    <div className="ic-page">
      <TopBar />
      <main className="ic-page-main">
        {!show.connected && <div className="ic-warn">캠큐 서버 연결 끊김 — 다시 연결하는 중…</div>}
        <IntercomPcPanel status={show.intercom} />
        <section className="ic-guide">
          <h3>쓰는 법</h3>
          <ul>
            <li>
              <b>카메라맨</b>: 캠큐 안드로이드 앱 큐 화면 위쪽 <b>🎧</b> 를 누르면 인터컴이 켜집니다. 블루투스 이어폰(통화용 마이크) 또는 유선 이어폰을
              연결하세요. 이어폰이 없으면 울림 방지를 위해 소리가 꺼져 있습니다.
            </li>
            <li>
              <b>말하기 버튼</b>: 짧게 탭하면 켜 둠(다시 누르면 끔), 길게 누르면 누르는 동안만. 화면이 꺼져도 인터컴은 계속됩니다(알림에서 끄기).
            </li>
            <li>
              <b>방송실</b>: 이 화면(캠큐 PC 에서 localhost 로 연 것)의 마이크 · 스트림덱 · 스위치 달린 데스크 마이크(소리 감지) · 앱의 "방송실" 화면.
            </li>
            <li>모두가 모두의 말을 듣는 파티라인입니다. 방송실은 대상을 골라 한 카메라에게만 말할 수도 있습니다.</li>
            <li>같은 Wi-Fi 안에서만 동작하며, 소리는 암호화되지 않습니다.</li>
          </ul>
        </section>
      </main>
    </div>
  );
}
