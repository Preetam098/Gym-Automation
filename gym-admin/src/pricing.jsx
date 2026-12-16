import React, { useState } from 'react';
import {
  ArrowRight, BadgeIndianRupee, Check, CircleAlert, Info, ShieldCheck, Sparkles, TrendingUp, X,
} from 'lucide-react';

// Entry is a single first-month payment with setup folded in, so the client never
// sees a separate setup line. Upgrade credits the folded setup against Full Setup.
export const paths = [
  {
    id: 'starter-month',
    name: 'Starter',
    tagline: 'Ek payment, poora system chalu',
    firstMonth: 1499,
    monthly: 899,
    setupFolded: 1000,
    featured: false,
    best: 'Pehli baar automation try karne ke liye',
    includes: [
      'Setup included — Sheet + email reports',
      'Daily owner email report (8 AM IST)',
      'Renewal + expiry reminders by email',
      'Monthly billing invoice tracking',
      'Panel se suspend / resume',
    ],
    excludes: [
      'WhatsApp reminders',
      'Enquiry follow-up nudges',
      'Multi-gym panel',
    ],
    upgrade: {
      to: 'Full Setup',
      credit: 1000,
      pay: 5999,
    },
  },
  {
    id: 'full-setup',
    name: 'Full Setup',
    tagline: 'Sab kuch, WhatsApp ke saath',
    firstMonth: 8999,
    monthly: 999,
    setupFolded: 8000,
    featured: true,
    best: 'Serious gyms jo turant chalu karna chahte hain',
    includes: [
      'Complete setup — Sheet, Forms, credentials',
      'Everything in Starter',
      'WhatsApp reminders (Meta Cloud API)',
      'Enquiry follow-up nudges',
      'Weekly + monthly summary reports',
      'Priority support (same day)',
    ],
    excludes: [],
    upgrade: null,
  },
];

export const plans = [
  {
    id: 'growth',
    name: 'Growth',
    tagline: 'Most gyms pick this',
    firstMonth: 8999,
    monthly: 999,
    includedGyms: 1,
    extraGym: 349,
    best: '1–2 gyms · 300–800 members',
  },
  {
    id: 'pro',
    name: 'Pro',
    tagline: 'Chains and multi-branch',
    firstMonth: 12999,
    monthly: 1499,
    includedGyms: 3,
    extraGym: 299,
    best: '3+ gyms · 800+ members',
  },
];

// What it actually costs us to keep one gym running for a month, in INR.
// Rates checked December 2026. GST shown separately because it is recoverable.
export const costs = [
  {
    group: 'Server',
    items: [
      { name: 'VPS (8 vCPU / 15 GB / 70 GB)', monthly: 2100, note: 'OVH VPS-4 · ₹2,240 listed, shared across clients' },
      { name: 'Domain (.in or .com)', monthly: 84, note: '₹1,000/year' },
      { name: 'SSL certificate', monthly: 0, note: "Let's Encrypt — free" },
      { name: 'Backups (off-server)', monthly: 150, note: 'Object storage, weekly' },
    ],
  },
  {
    group: 'Automation',
    items: [
      { name: 'n8n hosting', monthly: 0, note: 'Self-hosted on the same VPS' },
      { name: 'n8n execution time', monthly: 0, note: '1-min scan · negligible CPU' },
      { name: 'MongoDB', monthly: 0, note: 'Self-hosted container' },
      { name: 'WhatsApp Cloud API', monthly: 35, note: '~300 utility msgs × ₹0.115 · Meta direct' },
      { name: 'WhatsApp business number', monthly: 0, note: 'Gym ke apne number par, hum pay nahi karte' },
    ],
  },
  {
    group: 'Email',
    items: [
      { name: 'Zoho Mail Lite (5 GB)', monthly: 59, note: '₹708/year per mailbox, + GST' },
      { name: 'Transactional email', monthly: 0, note: 'Zoho SMTP quota me cover' },
    ],
  },
  {
    group: 'Panel & access',
    items: [
      { name: 'SSH tunnel / VPN', monthly: 0, note: 'Server se, koi third-party nahi' },
      { name: 'Monitoring (uptime)', monthly: 0, note: 'UptimeRobot free tier' },
      { name: 'Git hosting', monthly: 0, note: 'Private repo free' },
    ],
  },
  {
    group: 'Labour (per client)',
    items: [
      { name: 'Setup — 1.5 days', monthly: 0, note: 'One-time ₹2,000 · first month me charge' },
      { name: 'Monthly support', monthly: 400, note: '~4 hrs @ ₹100/hr' },
      { name: 'Reports + review call', monthly: 150, note: '~1.5 hrs' },
    ],
  },
];

const inr = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 });
const money = value => inr.format(value);

export const groupTotal = group => group.items.reduce((sum, item) => sum + item.monthly, 0);
export const infraTotal = costs.filter(g => g.group !== 'Labour (per client)').reduce((sum, g) => sum + groupTotal(g), 0);
export const labourTotal = costs.find(g => g.group === 'Labour (per client)').items.reduce((s, i) => s + i.monthly, 0);
export const setupLabour = 2000;

export const faqs = [
  {
    q: 'Free trial hai kya?',
    a: 'Nahi. Free trial nahi dete — timepass enquiries aati hain aur setup ka time free chala jaata hai. Iske bajaye Starter hai: pehla payment ₹1,499 (setup included), uske baad ₹899/month. Ye paid hai, isliye serious clients hi aate hain.',
  },
  {
    q: 'Starter me setup alag se kyun nahi dikhta?',
    a: 'Kyunki client ko ek hi number dikhna chahiye. ₹1,499 me ₹1,000 setup + ₹499 pehla month hai. Client ko “setup fee” ka shock nahi lagta, aur hamara kaam bhi cover ho jaata hai.',
  },
  {
    q: 'Starter se Full Setup me upgrade kaise hota hai?',
    a: 'Starter ke ₹1,499 me se ₹1,000 setup credit ho jaata hai. Full Setup ₹8,999 ka hai, to ₹5,999 aur dena hota hai. Monthly ₹999 ho jaata hai.',
  },
  {
    q: 'Starter me kya nahi milta?',
    a: 'WhatsApp reminders, enquiry follow-up nudges, aur multi-gym panel. Sirf email reports aur core automation milta hai. Ye jaan-boojh kar rakha hai taaki upgrade ka clear reason bane.',
  },
  {
    q: 'WhatsApp ka charge kaun deta hai?',
    a: 'Meta direct ₹0.115 per utility message leta hai (India, Oct 2026 rate). Ye gym ke apne WhatsApp Business account se katta hai — hum sirf setup karte hain. Marketing template ₹0.8631 hai, wo use nahi karte.',
  },
  {
    q: 'Ek gym chalane me aapki lagat kitni hai?',
    a: 'Infrastructure ~₹2,428/month poore server ka (saare clients mila ke). Per client labour ~₹550/month. To ek client par lagat ~₹550 + shared infra ka hissa. ₹899/month me margin ₹289 (32%) hai — sustainable.',
  },
  {
    q: 'Server me kya-kya chalta hai?',
    a: 'n8n (automation), MongoDB (gym data), Gym Admin panel, aur aerodocs (alag project). 8 vCPU / 15 GB RAM / 70 GB disk par sab comfortably chalta hai.',
  },
];

export const risks = [
  {
    title: '₹899 se kam mat jao',
    body: '₹699 par margin sirf ₹89 (12.7%) tha aur infra cover karne ke liye 28 clients chahiye the. ₹899 par margin ₹289 (32%) hai aur 9 clients kaafi hain. ₹1,499 pehla payment minimum hai.',
  },
  {
    title: 'Starter me WhatsApp mat do',
    body: 'Agar starter me WhatsApp bhi de diya to upgrade ki wajah hi nahi bachegi. WhatsApp, enquiry nudges aur multi-gym ko Full Setup me rakho.',
  },
  {
    title: 'Setup fee ko “free” mat bolo',
    body: '“Setup free hai” bolne se client value nahi samjhega aur upgrade credit ka concept bhi khatam ho jaayega. Bolo: “setup included hai”.',
  },
  {
    title: 'Upgrade credit invoice par likho',
    body: 'Starter ke ₹1,000 credit ka zikr invoice par karo. Client ko lagega paisa waste nahi hua, aur upgrade ka raasta saaf rahega.',
  },
  {
    title: 'WhatsApp cost gym ke account se',
    body: 'Meta ka charge gym ke apne WhatsApp Business account se kato, apne se nahi. Warna message volume badhne par aapka margin khatam.',
  },
  {
    title: '₹250 wale SaaS se mat ladо',
    body: 'CoachFit/Strakly ₹250/month par hain par self-serve hain. Aap managed ho — Sheet unki, kaam aapka, support aapka. Price match mat karo.',
  },
];

function PathCard({ path }) {
  return <article className={`path-card ${path.featured ? 'featured' : ''}`}>
    {path.featured && <span className="plan-flag"><Sparkles size={13} />Destination</span>}
    <header>
      <h3>{path.name}</h3>
      <p>{path.tagline}</p>
    </header>
    <div className="path-total">
      <small>Pehla payment</small>
      <strong>{money(path.firstMonth)}</strong>
      <span>setup included · uske baad {money(path.monthly)}/month</span>
    </div>
    <p className="plan-best">{path.best}</p>
    <ul>
      {path.includes.map(item => <li key={item}><Check size={15} />{item}</li>)}
      {path.excludes.map(item => <li key={item} className="excluded"><X size={15} />{item}</li>)}
    </ul>
    {path.upgrade && <div className="path-upgrade">
      <strong>Upgrade to {path.upgrade.to}</strong>
      <p>{money(path.upgrade.credit)} setup credit milega — sirf {money(path.upgrade.pay)} aur dena hoga.</p>
    </div>}
    <footer>
      <div><small>Then {money(path.monthly)}/month</small></div>
      <div className="plan-total"><small>First year</small>
        <strong>{money(path.firstMonth + path.monthly * 11)}</strong></div>
    </footer>
  </article>;
}

export default function Pricing({ onOpenGuide }) {
  const [gyms, setGyms] = useState(1);
  const growth = plans[0];
  const extra = Math.max(0, gyms - growth.includedGyms);
  const monthlyTotal = growth.monthly + extra * growth.extraGym;

  return <div className="content pricing-page">
    <section className="intro">
      <div><h1>Pricing &amp; plans</h1><p>Ek entry price, setup folded in. Free trial nahi. Internal reference — client ko dikhane se pehle quote confirm karo.</p></div>
      <span className="pricing-pill"><BadgeIndianRupee size={16} />GST 18% extra</span>
    </section>

    <section className="pricing-banner">
      <div><h2>Model: pehla payment me setup included</h2>
        <p>Client ko ek hi number dikhta hai. <strong>Starter ₹1,499</strong> (₹1,000 setup + ₹499 month 1), uske baad ₹899/month.
          <strong> Full Setup ₹8,999</strong>, uske baad ₹999/month. Starter ka ₹1,000 upgrade me credit hota hai.</p></div>
      <div className="path-flow" aria-label="Upgrade path">
        <span>Starter</span><ArrowRight size={14} /><span className="flow-dest">Full Setup</span>
      </div>
    </section>

    <section className="path-grid">
      {paths.map(path => <PathCard key={path.id} path={path} />)}
    </section>

    <div className="pricing-columns">
      <section className="registry quote-card" aria-labelledby="quote-heading">
        <div className="registry-header"><h2 id="quote-heading">Quick quote</h2><span className="quote-plan">Full Setup</span></div>
        <div className="quote-body">
          <label className="field"><span>Kitne gyms?</span>
            <input type="number" min="1" max="20" value={gyms} onChange={event => setGyms(Math.min(20, Math.max(1, Number(event.target.value) || 1)))} />
          </label>
          <dl className="quote-lines">
            <div><dt>Pehla payment (setup included)</dt><dd>{money(growth.firstMonth)}</dd></div>
            <div><dt>{growth.name} base</dt><dd>{money(growth.monthly)}/mo</dd></div>
            {extra > 0 && <div><dt>{extra} extra gym × {money(growth.extraGym)}</dt><dd>{money(extra * growth.extraGym)}/mo</dd></div>}
            <div className="quote-total"><dt>Monthly total</dt><dd>{money(monthlyTotal)}<small> + GST</small></dd></div>
            <div><dt>First year</dt><dd>{money(growth.firstMonth + monthlyTotal * 11)}</dd></div>
          </dl>
          <button className="secondary" onClick={onOpenGuide}><ArrowRight size={15} />Setup kya-kya cover karta hai</button>
        </div>
      </section>

      <section className="registry addon-card" aria-labelledby="addon-heading">
        <div className="registry-header"><h2 id="addon-heading">Bade setup</h2><span className="quote-plan">Multi-gym</span></div>
        <div className="table-wrap"><table>
          <thead><tr><th scope="col">Plan</th><th scope="col">Pehla</th><th scope="col">Monthly</th><th scope="col">Gyms</th></tr></thead>
          <tbody>{plans.map(plan => <tr key={plan.id}>
            <td><strong>{plan.name}</strong><small className="plan-sub">{plan.best}</small></td>
            <td>{money(plan.firstMonth)}</td>
            <td>{money(plan.monthly)}</td>
            <td>{plan.includedGyms}{plan.extraGym && <small className="plan-sub">+{money(plan.extraGym)}/gym</small>}</td>
          </tr>)}</tbody>
        </table></div>
      </section>
    </div>

    <section className="registry cost-card" aria-labelledby="cost-heading">
      <div className="registry-header">
        <div>
          <h2 id="cost-heading">Aapki actual lagat</h2>
          <p className="cost-sub">Har service ka monthly kharcha, INR me. Rates December 2026.</p>
        </div>
        <span className="quote-plan">Internal only</span>
      </div>
      <div className="table-wrap"><table>
        <thead><tr><th scope="col">Service</th><th scope="col">Monthly</th><th scope="col">Note</th></tr></thead>
        <tbody>
          {costs.map(group => <React.Fragment key={group.group}>
            <tr className="cost-group"><td colSpan={3}>{group.group}</td></tr>
            {group.items.map(item => <tr key={group.group + item.name}>
              <td>{item.name}</td>
              <td className="cost-amount">{item.monthly ? money(item.monthly) : <span className="cost-zero">₹0</span>}</td>
              <td className="cost-note">{item.note}</td>
            </tr>)}
            <tr className="cost-subtotal">
              <td>Subtotal — {group.group}</td>
              <td className="cost-amount">{money(groupTotal(group))}</td>
              <td />
            </tr>
          </React.Fragment>)}
        </tbody>
        <tfoot>
          <tr className="cost-total">
            <td>Infrastructure total</td>
            <td className="cost-amount">{money(infraTotal)}</td>
            <td className="cost-note">Poore server ka, saare clients mila ke</td>
          </tr>
          <tr className="cost-total">
            <td>Labour per client</td>
            <td className="cost-amount">{money(labourTotal)}</td>
            <td className="cost-note">Support + reports, per gym</td>
          </tr>
          <tr className="cost-total cost-grand">
            <td>Total per month</td>
            <td className="cost-amount">{money(infraTotal + labourTotal)}</td>
            <td className="cost-note">1 client + poora infra</td>
          </tr>
        </tfoot>
      </table></div>
      <footer className="registry-footer">GST 18% alag. WhatsApp message count gym ke volume par depend karta hai.</footer>
    </section>

    <section className="registry margin-card" aria-labelledby="margin-heading">
      <div className="registry-header"><h2 id="margin-heading">Margin per client</h2><span className="quote-plan">Break-even</span></div>
      <div className="table-wrap"><table>
        <thead><tr><th scope="col">Plan</th><th scope="col">Monthly charge</th><th scope="col">Per-client lagat</th><th scope="col">Margin</th><th scope="col">Break-even</th></tr></thead>
        <tbody>
          <tr>
            <td><strong>Starter</strong></td>
            <td>{money(899)}</td>
            <td>{money(labourTotal + 60)}</td>
            <td className="margin-pos">{money(899 - labourTotal - 60)}</td>
            <td>9 clients</td>
          </tr>
          <tr>
            <td><strong>Full Setup</strong></td>
            <td>{money(999)}</td>
            <td>{money(labourTotal + 95)}</td>
            <td className="margin-pos">{money(999 - labourTotal - 95)}</td>
            <td>7 clients</td>
          </tr>
          <tr>
            <td><strong>Pro</strong></td>
            <td>{money(1499)}</td>
            <td>{money(labourTotal + 120)}</td>
            <td className="margin-pos">{money(1499 - labourTotal - 120)}</td>
            <td>3 clients</td>
          </tr>
        </tbody>
      </table></div>
      <footer className="registry-footer">Per-client lagat = labour + uske WhatsApp/email ka hissa. Starter ₹699 par sirf ₹89 margin tha — isliye ₹899 kiya.</footer>
    </section>

    <section className="registry market-card" aria-labelledby="market-heading">
      <div className="registry-header"><h2 id="market-heading">Market benchmark</h2>
        <span className="quote-plan"><TrendingUp size={14} />India gym SaaS, Dec 2026</span></div>
      <div className="table-wrap"><table>
        <thead><tr><th scope="col">Product</th><th scope="col">Published price</th><th scope="col">Model</th></tr></thead>
        <tbody>
          <tr><td><strong>CoachFit</strong></td><td>₹250–299</td><td>Yearly SaaS, self-serve</td></tr>
          <tr><td><strong>OkFit</strong></td><td>₹500+</td><td>Tiered</td></tr>
          <tr><td><strong>MyGymDesk</strong></td><td>₹699–2,499</td><td>Tiered + GST</td></tr>
          <tr><td><strong>GymForce</strong></td><td>₹999–1,499</td><td>Tiered</td></tr>
          <tr><td><strong>KasratBook</strong></td><td>₹999–2,999</td><td>Yearly</td></tr>
          <tr className="market-us"><td><strong>Gym Admin</strong></td><td>₹699–1,499/mo</td><td>Managed + setup included</td></tr>
        </tbody>
      </table></div>
      <footer className="registry-footer">Sab prices +18% GST. Rates Dec 2026 ke public pages se.</footer>
    </section>

    <section className="registry risk-card" aria-labelledby="risk-heading">
      <div className="registry-header"><h2 id="risk-heading">Dhyan rakhne wali baatein</h2></div>
      <ul className="risk-list">
        {risks.map(item => <li key={item.title}>
          <span className="risk-icon"><CircleAlert size={16} /></span>
          <div><strong>{item.title}</strong><p>{item.body}</p></div>
        </li>)}
      </ul>
    </section>

    <section className="registry faq-card" aria-labelledby="faq-heading">
      <div className="registry-header"><h2 id="faq-heading">Common sawaal</h2></div>
      <div className="faq-list">
        {faqs.map(item => <details key={item.q}><summary>{item.q}</summary><p>{item.a}</p></details>)}
      </div>
    </section>

    <section className="pricing-guarantee">
      <div><ShieldCheck size={20} /><div><strong>Setup fold karo, alag mat dikhao</strong>
        <p>“Setup included” bolne se client ko shock nahi lagta. Alag ₹2,000 setup line dikhane se wo chala jaata hai.</p></div></div>
      <div><Info size={20} /><div><strong>Infra 9 clients se cover</strong>
        <p>Server ~₹2,428/month hai. Starter ke 9 clients, ya Full Setup ke 7 clients se infra cover ho jaata hai.</p></div></div>
    </section>
  </div>;
}
