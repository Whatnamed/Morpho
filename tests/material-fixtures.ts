import sharp from 'sharp';
import { randomFillSync } from 'node:crypto';
// Small, valid PDF with distinct text pages and one embedded scanned image page.
export async function pdfFixture(reader = false) {
 const jpeg=await sharp({create:{width:400,height:300,channels:3,background:'#e02020'}}).jpeg().toBuffer();
 const objects:Buffer[]=[];
 const add=(s:string|Buffer)=>{objects.push(typeof s==='string'?Buffer.from(s):s);return objects.length;};
 add(`<< /Type /Catalog /Pages 2 0 R ${reader?'/Outlines 11 0 R':''} >>`); add('<< /Type /Pages /Kids [4 0 R 6 0 R 8 0 R] /Count 3 >>');add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
 const stream=(bytes:Buffer)=>Buffer.concat([Buffer.from(`<< /Length ${bytes.length} >>\nstream\n`),bytes,Buffer.from('\nendstream')]);
 add('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 300] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>');add(stream(Buffer.from('BT /F1 18 Tf 20 200 Td (First real page) Tj ET')));
 add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 ${reader?'240] /Rotate 90':'300]'} /Resources << /Font << /F1 3 0 R >> >> /Contents 7 0 R >>`);
 add(stream(Buffer.from(`${reader?'0 0.75 0 rg 0 0 80 100 re f 0 0 0 rg ':''}BT /F1 18 Tf 20 200 Td (Second distinct page) Tj ET`)));
 add('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 300] /Resources << /XObject << /Scan 10 0 R >> >> /Contents 9 0 R >>');add(stream(Buffer.from('q 400 0 0 300 0 0 cm /Scan Do Q')));
 add(Buffer.concat([Buffer.from(`<< /Type /XObject /Subtype /Image /Width 400 /Height 300 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>\nstream\n`),jpeg,Buffer.from('\nendstream')]));
 if(reader) {
   add('<< /Type /Outlines /First 12 0 R /Last 12 0 R /Count 1 >>');
   add('<< /Title (Actual rotated page) /Parent 11 0 R /Dest [6 0 R /Fit] >>');
 }
 let pdf=Buffer.from('%PDF-1.7\n');const offsets=[0];objects.forEach((obj,i)=>{offsets.push(pdf.length);pdf=Buffer.concat([pdf,Buffer.from(`${i+1} 0 obj\n`),obj,Buffer.from('\nendobj\n')]);});const xref=pdf.length;
 pdf=Buffer.concat([pdf,Buffer.from(`xref\n0 ${objects.length+1}\n0000000000 65535 f \n${offsets.slice(1).map(o=>`${String(o).padStart(10,'0')} 00000 n \n`).join('')}trailer\n<< /Size ${objects.length+1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`)]);
 return pdf;
}
export async function materialFixtures() {
 const pdf=await pdfFixture();
 const image=await sharp(randomFillSync(Buffer.alloc(6000*4000*3)),{raw:{width:6000,height:4000,channels:3}}).withMetadata({orientation:6}).jpeg().toBuffer();
 return {pdf,image,markdown:Buffer.from('# Alpha\n\nFirst paragraph\n\n## Beta\n\nSecond paragraph')};
}
