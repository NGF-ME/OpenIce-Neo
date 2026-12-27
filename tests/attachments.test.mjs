// Pictures and recordings: what is accepted, who gets to see them, and what happens when nobody can.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { conversationOf, customConfig, fakeModel, geminiConfig, png, startApp, wav } from './support/fixture.mjs';

const upload = async (app, bytes, type) => app.post('/api/attachments', bytes, { 'Content-Type': type });
const picture = async (app, seed = 1) => (await upload(app, png(seed), 'image/png')).json.id;
const jpeg = Buffer.concat([Buffer.from([255, 216, 255, 225, 0, 8]), Buffer.from('GPS***'), Buffer.from([255, 224, 0, 4, 1, 2, 255, 218, 0, 4, 1, 1, 9, 9, 9, 255, 0, 7, 255, 217])]);
const describer = model => ({ adapter: 'openai', base_url: model.origin + '/v1', model: 'eyes', profile: 'generic', structured: 'none', copy_penalty: 'none', input_modalities: ['image', 'audio'], timeouts: { headers_ms: 9000, body_idle_ms: 9000, total_ms: 9000 } });

test('the type is read from the content; camera data is taken out', async t => {
  const model = await fakeModel(t), app = await startApp(t, { model });
  for (const [bytes, type, status] of [[png(), 'image/png', 201], [jpeg, 'image/jpeg', 201], [wav(), 'audio/wav', 201], [png(), 'image/jpeg', 400], [Buffer.from('<svg/>'), 'image/svg+xml', 400],
    [Buffer.from('nothing'), 'image/png', 400], [Buffer.alloc(3145729), 'image/png', 413], [wav(261, 1000), 'audio/wav', 413]]) assert.equal((await upload(app, bytes, type)).status, status, `${type} ${bytes.length}`);
  const { json } = await upload(app, jpeg, 'image/jpeg');
  await app.say('看这个', { attachments: [json.id] });
  const stored = await fetch(`${app.url}/api/attachments/${json.id}`);
  assert.deepEqual([stored.status, stored.headers.get('content-type'), stored.headers.get('x-content-type-options')], [200, 'image/jpeg', 'nosniff']);
  assert.equal(Buffer.from(await stored.arrayBuffer()).includes('GPS'), false);
  assert.equal((await app.get('/api/attachments/att_' + '0'.repeat(32))).status, 404);
});

test('a picture belongs to one message; five pictures, or a picture with a recording, are refused', async t => {
  const model = await fakeModel(t), app = await startApp(t, { model }), id = await picture(app);
  assert.equal((await app.chat('没有编号', { attachments: [id], request_id: undefined })).status, 400);
  await app.say('第一次', { attachments: [id] });
  assert.equal((await app.chat('第二次', { attachments: [id] })).status, 400);
  const many = await Promise.all([2, 3, 4, 5, 6].map(seed => picture(app, seed))), sound = (await upload(app, wav(), 'audio/wav')).json.id;
  assert.equal((await app.chat('五张', { attachments: many })).status, 400);
  assert.equal((await app.chat('混着发', { attachments: [many[0], sound] })).status, 400);
  assert.equal((await app.get('/api/album?date=2026-03-02')).json.attachments.length, 1);
});

test('the recommended service sees the picture itself, also when the second interface has to answer', async t => {
  const model = await fakeModel(t), app = await startApp(t, { model });
  await app.say('好看吗', { attachments: [await picture(app)] });
  assert.equal(conversationOf(model.of('reply')[0]).messages.at(-1).parts.find(part => part.inlineData).inlineData.data, png().toString('base64'));
  model.push('reply', { status: 503 });
  await app.say('这张呢', { attachments: [await picture(app, 2)] });
  assert.ok(model.of('reply').at(-1).body.messages.at(-1).content.some(part => part.image_url?.url === 'data:image/png;base64,' + png(2).toString('base64')));
  assert.equal(model.of('perception').length, 0);
});

test('a service that cannot see gets a short description from another one, once', async t => {
  const model = await fakeModel(t), { config, profile } = customConfig(model);
  config.endpoints.eyes = describer(model);
  config.roles.perception = ['eyes'];
  const app = await startApp(t, { model, inference: { config, profile } });
  assert.equal((await app.get('/api/state')).json.attachments.image, true);
  model.push('perception', '一只橘猫趴在窗台上');
  await app.say('看我拍的', { attachments: [await picture(app)] });
  await app.say('可爱吧');
  assert.equal(model.of('perception').length, 1);
  for (const request of model.of('reply')) assert.match(request.raw, /\[图片：一只橘猫趴在窗台上\]/);
  assert.ok(model.of('reply').every(request => !request.raw.includes('base64')), 'the picture itself is not sent there');
  assert.match(model.of('extraction')[0].raw, /一只橘猫趴在窗台上/);
  // The description could not be made: the chat goes on without one.
  model.push('perception', { status: 500 });
  await app.say('再看一张', { attachments: [await picture(app, 2)] });
  assert.match(conversationOf(model.of('reply').at(-1)).messages.at(-1).content, /再看一张\n\[图片\]$/);
  assert.equal((await app.say('', { attachments: [(await upload(app, wav(), 'audio/wav')).json.id] })).length > 0, true);
});

test('when no service can see, pictures are not offered and not accepted', async t => {
  const model = await fakeModel(t), app = await startApp(t, { model, inference: customConfig(model) });
  assert.equal((await app.get('/api/state')).json.attachments, null);
  assert.equal((await upload(app, png(), 'image/png')).status, 409);
});

test('pictures sent earlier are described, not sent, after a change to a service that cannot see', async t => {
  const model = await fakeModel(t), app = await startApp(t, { model });
  await app.say('留个纪念', { attachments: [await picture(app)] });
  const { writeConfig } = await import('./support/fixture.mjs');
  await app.restart({ between: () => writeConfig(app.dir, customConfig(model, 200_000)) });
  await app.say('还记得那张吗');
  assert.match(model.of('reply').at(-1).raw, /留个纪念\\n\[图片\]/);
  assert.equal(model.of('reply').at(-1).raw.includes('base64'), false);
});

test('many pictures: the oldest are taken out of the window in one go, and stay in the album', async t => {
  const model = await fakeModel(t), app = await startApp(t, { model, inference: geminiConfig(model) });
  const count = request => request.raw.split('"inlineData"').length - 1;
  for (let i = 0; i < 11; i++) await app.say(`第${i}组`, { attachments: await Promise.all([0, 1, 2, 3].map(n => picture(app, 10 + i * 4 + n))) });
  assert.deepEqual(model.of('reply').map(count), [4, 8, 12, 16, 20, 24, 28, 32, 36, 40, 20]);
  const { attachments } = (await app.get('/api/album?date=2026-03-02')).json;
  assert.deepEqual([attachments.length, attachments.filter(item => item.in_context).length], [44, 20]);
});

test('an upload that was never sent is removed after a day', async t => {
  const model = await fakeModel(t), app = await startApp(t, { model });
  await app.say('这张发出去了', { attachments: [await picture(app, 1)] });
  await picture(app, 2);
  const files = () => readdirSync(join(app.dir, 'attachments', '2026-03')).length;
  assert.equal(files(), 2);
  app.pass(25 * 60);
  await app.restart();
  assert.equal(files(), 1);
  assert.equal(existsSync(join(app.dir, 'attachments')), true);
});
