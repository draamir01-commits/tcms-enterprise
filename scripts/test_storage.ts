import fs from 'node:fs';

async function testStorage() {
  const config = JSON.parse(fs.readFileSync('firebase-applet-config.json', 'utf8'));
  const bucket = config.storageBucket;
  console.log('Testing storage bucket:', bucket);
  const url = `https://firebasestorage.googleapis.com/v0/b/${bucket}/o`;
  const res = await fetch(url);
  console.log('Storage list status:', res.status);
  const text = await res.text();
  console.log('Response body:', text);
}

testStorage().catch(console.error);
