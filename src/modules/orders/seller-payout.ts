import { unprocessable } from '../../common/errors/app-error.js';

const IFSC = /^[A-Z]{4}0[A-Z0-9]{6}$/;
const SWIFT = /^[A-Z]{4}[A-Z]{2}[A-Z0-9]{2}([A-Z0-9]{3})?$/;
const UPI = /^[\w.-]{2,}@[a-zA-Z]{2,}$/;

export function maskAccount(raw: unknown): string {
  const text = String(raw ?? '').replace(/\s/g, '');
  if (!text) return '';
  if (text.length <= 4) return '••••';
  return `••••${text.slice(-4)}`;
}

function text(value: unknown): string {
  return String(value ?? '').trim();
}

/** Bank, UPI, and wallet rules shared with the web and mobile seller confirmation forms. */
export function validateSellerPayout(raw: Record<string, unknown> | undefined): Record<string, unknown> {
  const source = raw ?? {};
  const method = text(source.method);
  const label = text(source.label);
  const errors: Record<string, string> = {};
  if (!method) errors.method = 'Choose how you want to be paid';

  if (method === 'upi') {
    const holder = text(source.holder);
    const upiId = text(source.upiId || source.account);
    if (holder.length < 2) errors.holder = 'Account holder name is required';
    if (!UPI.test(upiId)) errors.upiId = 'Enter a valid UPI ID, e.g. name@okbank';
    if (Object.keys(errors).length) throw unprocessable('Check the payout details.', errors);
    return { ...source, method, label: label || 'UPI', holder, upiId };
  }

  if (method === 'btc' || method === 'other') {
    const account = text(source.account || source.wallet);
    const holder = text(source.holder || source.bankName);
    if (holder.length < 2) errors.holder = 'Bank / wallet name is required';
    if (account.length < 6) errors.account = 'Enter a valid account or wallet number';
    if (Object.keys(errors).length) throw unprocessable('Check the payout details.', errors);
    return { ...source, method, label, holder, account };
  }

  const holder = text(source.holder);
  const bankName = text(source.bankName || source.bank);
  const account = text(source.account || source.accountNumber).replace(/\s/g, '');
  const ifsc = text(source.ifsc || source.swiftOrIfsc || source.code).toUpperCase();
  if (method !== 'bank_transfer') errors.method = 'Choose how you want to be paid';
  if (holder.length < 2) errors.holder = 'Enter the account holder name';
  if (bankName.length < 2) errors.bankName = 'Enter the bank name';
  if (!/^\d{6,18}$/.test(account)) errors.account = 'Enter a 6–18 digit account number';
  if (!(IFSC.test(ifsc) || SWIFT.test(ifsc))) errors.ifsc = 'Enter a valid IFSC (11 characters) or SWIFT (8 or 11)';
  if (Object.keys(errors).length) throw unprocessable('Check the bank account details.', errors);
  return {
    ...source,
    method: 'bank_transfer',
    label: label || 'Bank transfer',
    holder,
    bankName,
    account,
    accountMasked: maskAccount(account),
    ifsc,
  };
}
