// On-chain symbols are token metadata (untrusted): shown only as a plain ASCII identifier, else the address stands in.
export const shownSymbol = (symbol: string, address: string): string => (/^[A-Za-z0-9._:@-]{1,32}$/.test(symbol) ? symbol : address);
