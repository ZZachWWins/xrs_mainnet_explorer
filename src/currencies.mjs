// The currencies a reader can view XRS values in. xUSDC is the on-chain quote
// asset, shown as US dollars; every other currency is that dollar value converted
// with a public reference rate. `digits` is the number of fraction digits shown.
const fiat = (code, name, digits = 2) => Object.freeze({code, name, kind: 'fiat', digits});
const crypto = (code, name, digits, symbol) => Object.freeze({code, name, kind: 'crypto', digits, symbol});
export const BASE_CURRENCY = 'USD';
export const CURRENCIES = Object.freeze([
  fiat('USD', 'US Dollar'), fiat('EUR', 'Euro'), fiat('GBP', 'British Pound'), fiat('JPY', 'Japanese Yen', 0),
  fiat('CAD', 'Canadian Dollar'), fiat('AUD', 'Australian Dollar'), fiat('CHF', 'Swiss Franc'), fiat('CNY', 'Chinese Yuan'),
  fiat('INR', 'Indian Rupee'), fiat('BRL', 'Brazilian Real'), fiat('MXN', 'Mexican Peso'), fiat('KRW', 'South Korean Won', 0),
  fiat('SGD', 'Singapore Dollar'), fiat('HKD', 'Hong Kong Dollar'), fiat('NZD', 'New Zealand Dollar'), fiat('SEK', 'Swedish Krona'),
  fiat('NOK', 'Norwegian Krone'), fiat('DKK', 'Danish Krone'), fiat('PLN', 'Polish Zloty'), fiat('CZK', 'Czech Koruna'),
  fiat('HUF', 'Hungarian Forint', 0), fiat('RON', 'Romanian Leu'), fiat('TRY', 'Turkish Lira'), fiat('ZAR', 'South African Rand'),
  fiat('AED', 'UAE Dirham'), fiat('SAR', 'Saudi Riyal'), fiat('ILS', 'Israeli Shekel'), fiat('THB', 'Thai Baht'),
  fiat('IDR', 'Indonesian Rupiah', 0), fiat('MYR', 'Malaysian Ringgit'), fiat('PHP', 'Philippine Peso'), fiat('VND', 'Vietnamese Dong', 0),
  fiat('NGN', 'Nigerian Naira'), fiat('EGP', 'Egyptian Pound'), fiat('PKR', 'Pakistani Rupee'), fiat('BDT', 'Bangladeshi Taka'),
  fiat('UAH', 'Ukrainian Hryvnia'), fiat('ARS', 'Argentine Peso'), fiat('CLP', 'Chilean Peso', 0), fiat('COP', 'Colombian Peso', 0),
  fiat('PEN', 'Peruvian Sol'), fiat('KES', 'Kenyan Shilling'), fiat('GHS', 'Ghanaian Cedi'), fiat('MAD', 'Moroccan Dirham'),
  fiat('TWD', 'New Taiwan Dollar'),
  crypto('BTC', 'Bitcoin', 8, '₿'), crypto('ETH', 'Ether', 6, 'Ξ'), crypto('SOL', 'Solana', 4, 'SOL'),
]);
export const CURRENCY_CODES = Object.freeze(CURRENCIES.map(currency => currency.code));
/** Every code the rate source must supply (everything except the dollar base). */
export const RATE_CODES = Object.freeze(CURRENCY_CODES.filter(code => code !== BASE_CURRENCY));
export const currencyByCode = code => CURRENCIES.find(currency => currency.code === code) || null;
