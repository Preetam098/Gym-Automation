import { randomUUID } from 'node:crypto';
import nodemailer from 'nodemailer';
import { HttpError } from '../n8n.js';

export class DeliveryError extends HttpError {
  constructor(message, disposition) {
    super(502, message);
    this.disposition = disposition;
  }
}

const esc = value => encodeURIComponent(value);
const graph = 'https://graph.facebook.com/v27.0/';
const razorpayApi = 'https://api.razorpay.com/v1/';

export function providerAdapters({ mode = 'mock', fetchImpl = fetch, smtpHosts = [], onMock = () => {} } = {}) {
  const allowed = new Set(['smtp.gmail.com', 'smtp.office365.com', 'email-smtp.ap-south-1.amazonaws.com', 'smtp.zoho.com', 'smtppro.zoho.in', ...smtpHosts]);
  function requireMode(config) {
    if (config.adapter === 'mock') return false;
    if (mode !== 'provider') throw new HttpError(409, 'Real provider traffic is disabled on this server.');
    return true;
  }
  async function request(base, endpoint, auth, method = 'GET', body) {
    let response;
    try {
      response = await fetchImpl(base + endpoint, { method, redirect: 'error', signal: AbortSignal.timeout(12000),
        headers: { Authorization: auth, ...(body && !(body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}) },
        ...(body ? { body: body instanceof FormData ? body : JSON.stringify(body) } : {}),
      });
    } catch { throw new DeliveryError('Provider did not confirm the request outcome.', method === 'GET' ? 'retry' : 'unknown'); }
    if (!response.ok) {
      const detail = response.status === 429 ? 'retry' : response.status >= 500 && method !== 'GET' ? 'unknown'
        : response.status >= 500 ? 'retry' : 'failed';
      throw new DeliveryError('Provider returned HTTP ' + response.status + '.', detail);
    }
    try { return await response.json(); }
    catch { throw new DeliveryError('Provider returned an unreadable response.', method === 'GET' ? 'retry' : 'unknown'); }
  }
  const meta = (config, path, method, body) => request(graph, path, 'Bearer ' + config.accessToken, method, body);
  const razor = (config, path, method, body) => request(razorpayApi, path,
    'Basic ' + Buffer.from(config.keyId + ':' + config.keySecret).toString('base64'), method, body);
  function transport(config) {
    if (!allowed.has(config.host)) throw new HttpError(409, 'SMTP relay is not in the platform-approved host list.');
    return nodemailer.createTransport({ host: config.host, port: config.port, secure: config.port === 465,
      requireTLS: config.port === 587, auth: { user: config.username, pass: config.password },
      connectionTimeout: 7000, greetingTimeout: 7000, socketTimeout: 12000,
      disableFileAccess: true, disableUrlAccess: true, tls: { minVersion: 'TLSv1.2', rejectUnauthorized: true },
    });
  }
  async function metaPages(config, id, edge, fields) {
    const rows = [];
    let after;
    const seen = new Set();
    do {
      const query = new URLSearchParams({ fields, limit: '100', ...(after ? { after } : {}) });
      const page = await meta(config, esc(id) + '/' + edge + '?' + query);
      rows.push(...(page.data || []));
      after = page.paging?.next ? page.paging?.cursors?.after : null;
      if (after && (seen.has(after) || seen.size >= 20)) throw new HttpError(502, 'Provider catalogue pagination exceeded its safety bound.');
      seen.add(after);
    } while (after);
    return rows;
  }
  return {
    async verify(provider, config) {
      if (provider === 'upi') return { verification: 'Format checked; beneficiary not verified' };
      if (!requireMode(config)) return { templates: provider === 'whatsapp' ? [
        { name: 'mock_member_update', language: config.language, status: 'APPROVED', category: 'UTILITY', parameters: 1 },
        { name: 'mock_receipt', language: config.language, status: 'APPROVED', category: 'UTILITY', parameters: 1, document: true },
      ] : [] };
      if (provider === 'whatsapp') {
        const phones = await metaPages(config, config.businessId, 'phone_numbers', 'id');
        if (!phones.some(row => row.id === config.phoneId)) throw new HttpError(409, 'Phone Number ID does not belong to this business account.');
        const templates = await metaPages(config, config.businessId, 'message_templates', 'name,language,status,category,components,parameter_format');
        return { templates: templates.map(t => ({ name: t.name, language: t.language, status: t.status, category: t.category,
          parameters: new Set((t.components?.find(p => p.type === 'BODY')?.text || '').match(/\{\{\d+\}\}/g)).size,
          unsupported: t.parameter_format === 'NAMED' || t.components?.some(p =>
            (p.type === 'HEADER' && p.format !== 'DOCUMENT' && (p.format !== 'TEXT' || /\{\{/.test(p.text || ''))) ||
            (p.type === 'BUTTONS' && p.buttons?.some(button => /\{\{/.test(button.url || '') || button.type === 'COPY_CODE'))),
          document: t.components?.some(p => p.type === 'HEADER' && p.format === 'DOCUMENT'),
        })) };
      }
      if (provider === 'smtp') {
        try { await transport(config).verify(); }
        catch (error) { if (error instanceof HttpError) throw error; throw new HttpError(502, 'SMTP connection or authentication failed.'); }
      }
      if (provider === 'razorpay') await razor(config, 'orders?count=1');
      return {};
    },

    async send(channel, config, message) {
      if (!requireMode(config)) {
        onMock({ channel, ...message });
        if (String(message.to).includes('fail') || String(message.to).endsWith('0000')) throw new DeliveryError('Simulated transient provider failure.', 'retry');
        if (String(message.to).includes('unknown')) throw new DeliveryError('Simulated ambiguous provider response.', 'unknown');
        return { providerId: 'mock_' + randomUUID() };
      }
      if (channel === 'smtp') {
        try {
          const result = await transport(config).sendMail({
            from: { name: config.senderName, address: config.senderEmail }, replyTo: config.replyTo || undefined,
            to: message.to, subject: message.subject, text: message.text, html: message.html,
            attachments: message.pdf ? [{ filename: message.filename, content: message.pdf, contentType: 'application/pdf' }] : [],
          });
          if (!result.accepted?.length) throw new DeliveryError('SMTP relay rejected the recipient.', 'failed');
          return { providerId: result.messageId };
        } catch (error) {
          if (error instanceof HttpError) throw error;
          const status = error.responseCode;
          throw new DeliveryError('SMTP did not confirm relay acceptance.', status >= 400 && status < 500 ? 'retry'
            : status >= 500 || error.code === 'EAUTH' ? 'failed' : 'unknown');
        }
      }
      const components = message.parameters.length ? [{ type: 'body', parameters: message.parameters.map(text => ({ type: 'text', text })) }] : [];
      if (message.pdf && message.document) {
        const data = new FormData();
        data.set('messaging_product', 'whatsapp');
        data.set('type', 'application/pdf');
        data.set('file', new Blob([message.pdf], { type: 'application/pdf' }), message.filename);
        const media = await meta(config, esc(config.phoneId) + '/media', 'POST', data);
        components.unshift({ type: 'header', parameters: [{ type: 'document', document: { id: media.id, filename: message.filename } }] });
      }
      const result = await meta(config, esc(config.phoneId) + '/messages', 'POST', {
        messaging_product: 'whatsapp', to: message.to.replace(/^\+/, ''), type: 'template',
        template: { name: message.template, language: { code: message.language }, ...(components.length ? { components } : {}) },
      });
      const providerId = result.messages?.[0]?.id;
      if (!providerId) throw new DeliveryError('Meta did not return a message ID.', 'unknown');
      return { providerId };
    },

    async createPayment(config, intent) {
      if (!requireMode(config)) return { id: 'mock_' + intent._id, simulated: true };
      const common = { amount: intent.amountPaise, currency: 'INR', notes: { gym: String(intent.gymId), intent: intent._id } };
      return intent.kind === 'order' ? razor(config, 'orders', 'POST', { ...common, receipt: intent._id })
        : razor(config, 'payment_links', 'POST', { ...common, reference_id: intent._id, accept_partial: false,
          notify: { sms: false, email: false }, reminder_enable: false, description: 'Gym membership payment' });
    },

    async payment(config, intent, paymentId, simulation) {
      if (!requireMode(config)) {
        if (!simulation) throw new HttpError(400, 'Use the explicit mock payment action.');
        return { id: paymentId, order_id: intent.providerId, amount: simulation.amount, currency: 'INR', status: simulation.status };
      }
      return razor(config, 'payments/' + esc(paymentId));
    },
    async relatedPayment(config, intent) {
      if (!requireMode(config)) return null;
      if (intent.kind === 'order') {
        const order = await razor(config, 'orders/' + esc(intent.providerId));
        if (order.id !== intent.providerId || order.notes?.gym !== String(intent.gymId) || order.notes?.intent !== intent._id ||
          order.receipt !== intent._id || order.amount !== intent.amountPaise || order.currency !== 'INR') return null;
        const result = await razor(config, 'orders/' + esc(intent.providerId) + '/payments');
        return (result.items || []).find(row => row.status === 'captured')?.id;
      }
      const link = await razor(config, 'payment_links/' + esc(intent.providerId));
      if (link.status !== 'paid' || link.reference_id !== intent._id || link.amount !== intent.amountPaise || link.currency !== 'INR' ||
          link.notes?.gym !== String(intent.gymId) || link.notes?.intent !== intent._id) return null;
      return link.payments?.find(pay => pay.status === 'captured')?.payment_id;
    },
  };
}
