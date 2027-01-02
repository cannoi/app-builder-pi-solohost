import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';

const cwd = 'projects/cozy-cat-dog-boarding-studio/source';
const port = 18089;
const base = `http://127.0.0.1:${port}`;

async function waitUp(child, getErr) {
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`${base}/health`);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('Server failed to start: ' + getErr());
}

async function run() {
  let stderr = '';
  const child = spawn('node', ['src/server.js'], { cwd, env: { ...process.env, PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stderr.on('data', (d) => { stderr += d.toString(); });

  try {
    await waitUp(child, () => stderr);
    const html = await (await fetch(`${base}/`)).text();
    const js = await (await fetch(`${base}/app.js`)).text();
    const css = await (await fetch(`${base}/styles.css`)).text();

    for (const id of ['app-title', 'locale-switcher', 'dashboard-tab', 'pets-tab', 'services-tab', 'appointments-tab', 'main']) {
      assert.ok(html.includes(`id="${id}"`), `Missing #${id} in index.html`);
    }
    assert.ok(!js.includes('confirm('), 'app.js must not call window.confirm');
    assert.ok(html.includes('data-tab="dashboard"'), 'Missing data-tab');
    assert.ok(css.includes('#f8f4ec') && css.includes('#0f766e'), 'Missing calm warm sand & studio teal palette tokens');

    // Validation checks (400 / 404)
    assert.equal((await fetch(`${base}/api/pets`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}) })).status, 400);
    assert.equal((await fetch(`${base}/api/services`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'X', duration_min: -5, price: 10 }) })).status, 400);
    assert.equal((await fetch(`${base}/api/appointments`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pet_id: 99999, service_id: 99999, date: 'bad', time: 'bad', status: 'nope' }) })).status, 400);
    assert.equal((await fetch(`${base}/api/pets/999999`)).status, 404);
    assert.equal((await fetch(`${base}/api/unknown-route`)).status, 404);

    // Malformed JSON
    assert.equal((await fetch(`${base}/api/pets`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{bad' })).status, 400);

    // Full CRUD: Pet
    const pCreate = await (await fetch(`${base}/api/pets`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'SmokeBuddy', species: 'Dog', breed: 'Shiba', owner_name: 'Test Owner', owner_phone: '0999-000-111' }) })).json();
    assert.ok(pCreate.id > 0);
    const pUpd = await (await fetch(`${base}/api/pets/${pCreate.id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'SmokeBuddy2', species: 'Dog', breed: 'Shiba Inu', owner_name: 'Test Owner', owner_phone: '0999-000-222' }) })).json();
    assert.equal(pUpd.name, 'SmokeBuddy2');

    // Full CRUD: Service
    const sCreate = await (await fetch(`${base}/api/services`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Smoke Spa', duration_min: 75, price: 65.5 }) })).json();
    assert.ok(sCreate.id > 0);
    const sUpd = await (await fetch(`${base}/api/services/${sCreate.id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Smoke Spa Plus', duration_min: 90, price: 70 }) })).json();
    assert.equal(sUpd.price, 70);

    // Full CRUD: Appointment (JOIN fields + filters + dashboard)
    const today = new Date().toISOString().slice(0, 10);
    const aCreate = await (await fetch(`${base}/api/appointments`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pet_id: pCreate.id, service_id: sCreate.id, date: today, time: '14:15', status: 'completed', notes: 'Smoke note' }) })).json();
    assert.equal(aCreate.pet_name, 'SmokeBuddy2');
    assert.equal(aCreate.service_name, 'Smoke Spa Plus');
    assert.equal(aCreate.price, 70);
    assert.equal((await (await fetch(`${base}/api/appointments?status=completed&q=SmokeBuddy2`)).json()).length, 1);

    const dash = await (await fetch(`${base}/api/dashboard`)).json();
    assert.ok(dash.revenue >= 70);
    assert.ok(dash.petsCount >= 4);

    const aUpd = await (await fetch(`${base}/api/appointments/${aCreate.id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pet_id: pCreate.id, service_id: sCreate.id, date: today, time: '15:00', status: 'cancelled', notes: 'Updated note' }) })).json();
    assert.equal(aUpd.status, 'cancelled');

    // Persistence across server restart (verify SmokeBuddy2 still exists before delete!)
    child.kill('SIGTERM');
    await new Promise((r) => child.once('exit', r));

    let stderr2 = '';
    const child2 = spawn('node', ['src/server.js'], { cwd, env: { ...process.env, PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] });
    child2.stderr.on('data', (d) => { stderr2 += d.toString(); });
    try {
      await waitUp(child2, () => stderr2);
      const persistedPet = await (await fetch(`${base}/api/pets/${pCreate.id}`)).json();
      assert.equal(persistedPet.name, 'SmokeBuddy2');
      const persistedAppt = await (await fetch(`${base}/api/appointments/${aCreate.id}`)).json();
      assert.equal(persistedAppt.status, 'cancelled');
      assert.equal(persistedAppt.notes, 'Updated note');

      // Clean up test records (also verify ON DELETE CASCADE if we delete pet!)
      assert.equal((await fetch(`${base}/api/services/${sCreate.id}`, { method: 'DELETE' })).status, 200);
      assert.equal((await fetch(`${base}/api/pets/${pCreate.id}`, { method: 'DELETE' })).status, 200);
      assert.equal((await fetch(`${base}/api/appointments/${aCreate.id}`)).status, 404);

      const petsAfter = await (await fetch(`${base}/api/pets`)).json();
      const svcsAfter = await (await fetch(`${base}/api/services`)).json();
      const apptsAfter = await (await fetch(`${base}/api/appointments`)).json();
      assert.equal(petsAfter.length, 3);
      assert.equal(svcsAfter.length, 3);
      assert.equal(apptsAfter.length, 3);
      console.log('PET_STUDIO_LIVE_CRUD_PASS', JSON.stringify({ pets: petsAfter.length, services: svcsAfter.length, appts: apptsAfter.length, dashRevenue: dash.revenue }));
    } finally {
      child2.kill('SIGTERM');
    }
  } finally {
    if (!child.killed) child.kill('SIGTERM');
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
