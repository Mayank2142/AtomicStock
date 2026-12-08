-- Reprice existing demo SKUs in paise. Reservations retain the amounts and
-- currencies already frozen for checkout and payment reconciliation.
UPDATE skus SET unit_price = unit_price * 20;
