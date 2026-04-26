# Hardware Polling & Robustness Standards

Sisyphus, before committing any code related to the ACR155U reader or `smartcard` package, ensure you have passed these strict checks:

1. **Non-Blocking Loop:** The hardware listener must be fully asynchronous. It must yield to the Node.js event loop. Do not use blocking `while(true)` loops.
2. **Graceful Disconnects:** Implement a `try-catch` and event listener for `device-removed` or `error`. If the USB is yanked, the Node.js process MUST NOT CRASH. It should log the error and wait for a `device-inserted` event.
3. **Memory Leak Prevention:** Ensure that event listeners on the `card` or `device` objects are not duplicated every time a card is tapped. Attach listeners once during initialization.
