# PLT-4552: BFF production environment declaration

- Linear: PLT-4552
- Component: field-cafe-order-bff 0.1.2

## Change

Declare the production overlay explicitly so `compute apps apply --environment production` can resolve the BFF entry while keeping its preview overlay isolated. The production overlay inherits the existing base Worker configuration.

## Verification

- Manifest production dry run: passed; resolves the BFF and its production secret reference without mutating the app.
- Production deployment and shared-order enablement remain tracked by PLT-4552 and PLT-4537.
