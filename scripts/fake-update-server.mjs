// CI 시험용 가짜 GitHub 릴리스 API (자동 업데이트 시험, .github/workflows/release.yml)
// 사용: node scripts/fake-update-server.mjs <설치 파일 경로> [포트]
//   GET /repos/<아무 저장소>/releases → 그 설치 파일 하나가 올라간 릴리스 목록 (GitHub 와 같은 형식: digest = sha256)
//   GET /dl/<파일 이름>              → 설치 파일
//   GET /stats                       → { downloads }
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';

const [file, port = '47999'] = process.argv.slice(2);
if (!file) {
  console.error('사용: node scripts/fake-update-server.mjs <설치 파일> [포트]');
  process.exit(2);
}
const buf = readFileSync(file);
const name = basename(file);
const version = /-v(\d+\.\d+\.\d+)-/.exec(name)?.[1];
if (!version) {
  console.error(`파일 이름에서 버전을 찾지 못함: ${name}`);
  process.exit(2);
}
const digest = `sha256:${createHash('sha256').update(buf).digest('hex')}`;
const base = `http://127.0.0.1:${port}`;
let downloads = 0;

createServer((req, res) => {
  const url = (req.url ?? '').split('?')[0];
  if (/^\/repos\/[^/]+\/[^/]+\/releases$/.test(url)) {
    res.setHeader('content-type', 'application/json');
    res.end(
      JSON.stringify([
        {
          tag_name: `v${version}`,
          name: `CamCue v${version}`,
          body: '## 다운로드\n\n(생략)\n\n## 변경 사항\n\n### 추가\n- CI 자동 업데이트 시험',
          draft: false,
          prerelease: true,
          html_url: `${base}/release`,
          published_at: new Date().toISOString(),
          assets: [{ name, size: buf.length, digest, state: 'uploaded', browser_download_url: `${base}/dl/${name}` }],
        },
      ]),
    );
    return;
  }
  if (url === `/dl/${name}`) {
    downloads++;
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': buf.length });
    res.end(buf);
    return;
  }
  if (url === '/stats') {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ downloads }));
    return;
  }
  res.statusCode = 404;
  res.end('not found');
}).listen(Number(port), '127.0.0.1', () => console.log(`가짜 업데이트 서버 ${base} → ${name} (${buf.length} bytes, ${digest})`));
