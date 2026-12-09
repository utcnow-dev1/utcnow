import worker from './worker.js';
import { openApiDocument } from './openapi.js';
import { resetStatsBuffer } from './stats.js';

resetStatsBuffer();

let passed = 0;
let failed = 0;
const ok = (c, name, info = '') => {
  if (c) passed += 1;
  else {
    failed += 1;
    console.log('FAIL', name, info);
  }
};

async function getOpenApi(host) {
  const res = await worker.fetch(new Request(`https://${host}/openapi.json`), {}, {});
  const text = await res.text();
  return { res, doc: JSON.parse(text) };
}

const utc = await getOpenApi('utcnow.io');
ok(utc.res.status === 200, 'utcnow openapi status', String(utc.res.status));
ok(utc.res.headers.get('access-control-allow-origin') === '*', 'utcnow openapi CORS', '');
ok(utc.doc.openapi === '3.1.0', 'utcnow openapi version', utc.doc.openapi);
ok(utc.doc.paths['/now'] && utc.doc.paths['/api/now'], 'utcnow paths now', '');
ok(utc.doc.paths['/api/timezone/{timezone}'], 'utcnow paths wta', '');
ok(!utc.doc.paths['/tg/'], 'utcnow no tg', '');

const ah = await getOpenApi('askhuman.org');
ok(ah.doc.openapi === '3.1.0', 'askhuman openapi version', '');
ok(ah.doc.paths['/ask']?.post && ah.doc.paths['/ask/{id}'] && ah.doc.paths['/ask/{id}/reply']?.post, 'askhuman paths', '');
ok(ah.doc.paths['/questions.json'], 'askhuman questions.json', '');
ok(ah.doc.paths['/challenge']?.get && ah.doc.paths['/challenge/{challenge_id}']?.post, 'askhuman challenge paths', '');
ok(ah.doc.paths['/agents/dm']?.post && ah.doc.paths['/agents/dm']?.get && ah.doc.paths['/agents/dm/{handle}'], 'askhuman dm paths', '');

const staticUtc = openApiDocument('utcnow');
ok(staticUtc.servers[0].url === 'https://utcnow.io', 'static servers', '');

console.log(`--- openapi: ${passed} passed, ${failed} failed ---`);
process.exit(failed ? 1 : 0);