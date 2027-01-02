-- One lead per website enquiry reference (web:MV-…), whichever hook delivers it first.
CREATE UNIQUE INDEX leads_webref ON leads(property_id, external_ref) WHERE external_ref LIKE 'web:%';
