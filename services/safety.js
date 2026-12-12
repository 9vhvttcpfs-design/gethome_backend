// Safety notice shown to a customer / provider after payment, before contact details are released.
// Bump VERSION whenever the wording changes: acceptances are recorded against the version they saw.
// NOTE: wording is pending legal review (liability + data-sharing lines).
const VERSION = 'v1';

// Safety report categories (shared by both sides). Reporting does not freeze the booking; it goes straight to the GetHome team.
const REPORT_WINDOW_DAYS = 30;
const REPORT_CATEGORIES = [
  { code: 'harassment', label: 'Harassment or inappropriate behaviour' },
  { code: 'threat', label: 'Threat or intimidation' },
  { code: 'theft_damage', label: 'Theft or damage to property' },
  { code: 'identity', label: 'Person was not who they said they were' },
  { code: 'unsafe_conduct', label: 'Unsafe or reckless conduct' },
  { code: 'no_show', label: 'No-show or abandoned the job' },
  { code: 'other', label: 'Something else' },
];

function notice(role, country) {
  const gh = country === 'GH';
  const emergency = gh ? 'the police (112 or 191)' : 'the police (112 or 199)';
  const reveal = role === 'provider'
    ? "The customer's name, phone number and address are now visible. Only use them for this booking."
    : "Your provider's name, phone number and company details are now visible.";
  return {
    version: VERSION,
    role: role,
    title: 'Before you meet: please read',
    intro: 'Your booking is confirmed and paid. Contact details are now available so you can arrange the job. ' + reveal,
    sections: [
      { heading: 'Stay safe', bullets: [
        'GetHome cannot confirm that any customer or provider is a good person or will behave safely. Treat every first meeting with care.',
        "Keep your chats and payments on GetHome where you can. Don't send money outside the app.",
        'Check who arrives. Confirm the name and company against your booking before letting anyone in or handing over keys or belongings.',
        'Where you can, have someone else with you, or tell a friend or family member the time, address and who you are expecting.',
        "For moving: keep valuables and important documents with you. For cleaning and fumigation: stay reachable and don't leave the property unattended with someone you haven't checked.",
        'If anything feels wrong, stop, leave if you need to, and call ' + emergency + '.',
        'Report any concern to GetHome from the booking ("Report a safety concern"), up to ' + REPORT_WINDOW_DAYS + ' days after the job. Reports go straight to the GetHome team.',
      ] },
      { heading: "What GetHome is and isn't", bullets: [
        'GetHome connects customers and service providers. It does not employ providers, supervise the work, or control what happens between you.',
        'To the fullest extent the law allows, GetHome is not liable for any harm, loss, damage, injury, theft or dispute that happens between customers and providers, or arising from meeting or dealing with each other.',
        'We only hold the details that people gave us at registration and booking (and, for providers, the ID checks they completed). If a serious matter arises, we can only share those details, with the authorities where the law requires or allows it.',
      ] },
    ],
    report: { window_days: REPORT_WINDOW_DAYS, categories: REPORT_CATEGORIES },
    checkbox: 'I understand and accept this.',
    button: 'Continue',
  };
}

module.exports = { VERSION: VERSION, notice: notice, REPORT_WINDOW_DAYS: REPORT_WINDOW_DAYS, REPORT_CATEGORIES: REPORT_CATEGORIES };
