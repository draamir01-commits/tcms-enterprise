import fs from 'node:fs';
import * as pdfjs from 'pdfjs-dist';

async function inspect(filePath: string) {
  const data = new Uint8Array(fs.readFileSync(filePath));
  const doc = await pdfjs.getDocument({ data }).promise;
  console.log('=== FILE:', filePath, 'PAGES:', doc.numPages, '===');
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const vp = page.getViewport({ scale: 1 });
    console.log(`Page ${i}: width=${vp.width}pt (${(vp.width * 25.4 / 72).toFixed(1)}mm), height=${vp.height}pt (${(vp.height * 25.4 / 72).toFixed(1)}mm)`);
    const textContent = await page.getTextContent();
    const strings = textContent.items.map((item: any) => item.str).filter(Boolean);
    console.log(`Text count: ${strings.length}\nContent:\n${strings.join(' \n ')}`);
  }
}

async function main() {
  const files = [
    'public/assets/aistudio/CARD-2026-0019___Syed_Rufi_Alam_98fcee66.pdf',
    'public/assets/aistudio/Pre-Issuance_Preview___ENR-2026-0001_21e8c5c5.pdf',
    'public/assets/aistudio/CERT-ALHOSNAR-2026-000006___Shahryar_Raees_61ba57e9.pdf'
  ];
  for (const f of files) {
    if (fs.existsSync(f)) {
      await inspect(f);
    }
  }
}

main().catch(console.error);
