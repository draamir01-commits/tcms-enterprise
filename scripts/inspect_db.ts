import fs from 'node:fs';

async function main() {
  const config = JSON.parse(fs.readFileSync('firebase-applet-config.json', 'utf8'));
  const authRes = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${config.apiKey}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'superadmin@tcms.internal', password: 'Password123!', returnSecureToken: true })
  });
  const authData = await authRes.json();
  if (!authData.idToken) {
    console.log('Login failed:', authData);
    return;
  }
  const token = authData.idToken;
  const dbUrl = `https://firestore.googleapis.com/v1/projects/${config.projectId}/databases/${config.firestoreDatabaseId}/documents`;

  // 1. Tenants
  const tRes = await fetch(`${dbUrl}/tenants`, { headers: { Authorization: `Bearer ${token}` } });
  const tData = await tRes.json();
  console.log('=== TENANTS ===');
  for (const doc of (tData.documents || [])) {
    console.log(doc.name.split('/').pop(), JSON.stringify(doc.fields));
  }

  // 2. Company Settings
  const csRes = await fetch(`${dbUrl}/companySettings`, { headers: { Authorization: `Bearer ${token}` } });
  const csData = await csRes.json();
  console.log('=== COMPANY SETTINGS ===');
  for (const doc of (csData.documents || [])) {
    console.log(doc.name.split('/').pop(), JSON.stringify(doc.fields));
  }

  // 3. Candidates (look for Syed Rufi Alam)
  const candRes = await fetch(`${dbUrl}/candidates?pageSize=20`, { headers: { Authorization: `Bearer ${token}` } });
  const candData = await candRes.json();
  console.log('=== CANDIDATES ===');
  for (const doc of (candData.documents || [])) {
    const f = doc.fields || {};
    console.log(doc.name.split('/').pop(), f.candidateId?.stringValue, f.fullNameEn?.stringValue, 'photoFileId:', f.photoFileId?.stringValue);
  }

  // 4. Certificates
  const certRes = await fetch(`${dbUrl}/certificates?pageSize=10`, { headers: { Authorization: `Bearer ${token}` } });
  const certData = await certRes.json();
  console.log('=== CERTIFICATES ===');
  for (const doc of (certData.documents || [])) {
    const f = doc.fields || {};
    console.log(doc.name.split('/').pop(), f.certificateNumber?.stringValue, 'pdfFileId:', f.pdfFileId?.stringValue);
  }

  // 5. Training Cards
  const cardRes = await fetch(`${dbUrl}/trainingCards?pageSize=10`, { headers: { Authorization: `Bearer ${token}` } });
  const cardData = await cardRes.json();
  console.log('=== TRAINING CARDS ===');
  for (const doc of (cardData.documents || [])) {
    const f = doc.fields || {};
    console.log(doc.name.split('/').pop(), f.cardSerialNumber?.stringValue, 'pdfFileId:', f.pdfFileId?.stringValue);
  }
}

main().catch(console.error);
