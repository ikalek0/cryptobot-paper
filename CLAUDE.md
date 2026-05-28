# BAFIR Cryptobot — Hard Invariants

1. **capitalUsdc** always comes from config (`process.env.CAPITAL_USDC`), never from Binance balance.

2. **qty** must be floored to `stepSize` before writing to DB or sending an order.

3. **sendMessage** (Telegram) never aborts DB persistence; each runs in its own independent `try/catch`.

4. Operator command **/sell** closes the position in DB immediately without waiting for the fill event.

5. **/sync** performs bidirectional reconciliation: forward pass creates missing open positions, reverse pass closes orphan positions found in DB but not on exchange.

6. **BNB in spot** can grow organically via Earn rewards; any BNB monitoring must only flag if there is MORE BNB than expected, never for equal or less.
