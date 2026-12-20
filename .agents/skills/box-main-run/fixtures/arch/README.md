# Checkout fixture

The box run's fixture for `adopt-project.feature-architecture` (SLNT-1735): a small checkout service
whose code has a user flow (`app.py`: cart, address, payment, confirmation), a state machine
(`orders.py`: an order's `orders.status` from `cart` to `delivered` or `cancelled`) and a database
schema (`schema.sql`, queried in `db.py`).
