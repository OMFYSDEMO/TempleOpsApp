-- A stay the owner leaves out of sales commission (already paid in an earlier month, a website booking), with why.
ALTER TABLE bookings ADD COLUMN commission_left_out TEXT;
