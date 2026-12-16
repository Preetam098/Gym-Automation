import QRCode from 'qrcode';
import PDFDocument from 'pdfkit';
import { HttpError } from '../n8n.js';

export function publicRegistrationUrl(input) {
  let url;
  try { url = new URL(input); } catch { throw new HttpError(400, 'Enter the full public Google Form URL.'); }
  if (url.origin !== 'https://docs.google.com' || url.username || url.password || url.search || url.hash ||
      !/^\/forms\/d\/e\/[\w-]{20,160}\/viewform\/?$/.test(url.pathname)) {
    throw new HttpError(400, 'Use the public Google Forms responder URL ending in /viewform.');
  }
  return url.href.replace(/\/$/, '');
}

export function logoBuffer(value) {
  if (!value) return null;
  const match = /^data:image\/(png|jpeg);base64,([\w+/]+={0,2})$/.exec(value);
  if (!match) throw new HttpError(400, 'Upload a PNG or JPEG logo under 350 KB.');
  const data = Buffer.from(match[2], 'base64');
  const valid = match[1] === 'png'
    ? data.length > 24 && data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) &&
      data.readUInt32BE(16) <= 1600 && data.readUInt32BE(20) <= 1600
    : data.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'));
  if (!valid || data.length > 350_000) throw new HttpError(400, 'Invalid logo or image exceeds its size limit.');
  return data;
}

export function registrationPng(url, trustedBuiltIn = false) {
  return QRCode.toBuffer(trustedBuiltIn ? url : publicRegistrationUrl(url), { width: 600, margin: 4, errorCorrectionLevel: 'M' });
}

export async function registrationPoster(settings, gymName, res, trustedBuiltIn = false) {
  const png = await registrationPng(settings.registrationUrl, trustedBuiltIn);
  const logo = logoBuffer(settings.logo);
  const doc = new PDFDocument({ size: 'A4', margin: 56, autoFirstPage: true });
  res.type('application/pdf').attachment('gym-registration-poster.pdf');
  doc.pipe(res);
  doc.rect(0, 0, 595, 842).fill('#eef7f1');
  doc.roundedRect(35, 37, 525, 768, 25).fill('#ffffff');
  doc.fillColor('#196445').font('Helvetica-Bold').fontSize(13)
    .text(settings.environment === 'staging' ? 'STAGING  /  TEST REGISTRATION' : 'MEMBER REGISTRATION', 56, 72, { align: 'center' });
  if (logo) {
    try { doc.image(logo, 250, 102, { fit: [95, 75], align: 'center' }); }
    catch { /* An unsupported image must not prevent the QR and instructions from rendering. */ }
  }
  doc.fillColor('#12271e').fontSize(23).text(settings.name || gymName, 56, 183, { align: 'center' });
  doc.fontSize(45).text('Scan to Join', 56, 228, { align: 'center' });
  doc.image(png, 138, 302, { width: 319 });
  doc.font('Helvetica').fontSize(13).text('Open your camera, scan the code and complete the registration form.', 75, 660, { width: 445, align: 'center' });
  doc.fontSize(12).fillColor('#41564a').text(settings.contactNumber ? 'Questions? Call ' + settings.contactNumber :
    'Contact the gym desk if you need help.', 72, 713, { width: 451, align: 'center' });
  doc.end();
}
