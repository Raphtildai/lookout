# WiFi Billing

A hotspot WiFi service in Kenya. Customers connect to the WiFi, choose a time package, pay with M-Pesa and get online automatically.

## How to get online
1. Connect to the WiFi network.
2. The login page opens (if it does not, open any website in the browser).
3. Choose a package and enter your M-Pesa phone number.
4. Approve the M-Pesa prompt on your phone with your PIN.
5. You are connected automatically when the payment is confirmed.

## Packages
- TODO(owner): list packages and prices (e.g. 1 hour, 1 day, 1 week).

## Common problems
- **Paid but not connected:** wait one minute and reload the login page. If still not connected, the assistant should collect the M-Pesa confirmation code and escalate to the owner.
- **No M-Pesa prompt:** check that the phone number is correct (07… or 01…), that the phone is on, and try again.
- **Package ended early:** packages are time-based from the moment of payment, not data-based. TODO(owner): confirm.

## Support
- TODO(owner): support phone / WhatsApp number and hours.

## What the assistant must not do
- Never promise refunds or free time, never ask for an M-Pesa PIN, and never reveal other customers' details.

## Runbook (for the owner)
- Payments failing: check the M-Pesa (Daraja) callback URL and credentials.
- Paid but not connected: check that the MikroTik router is reachable from the server.
