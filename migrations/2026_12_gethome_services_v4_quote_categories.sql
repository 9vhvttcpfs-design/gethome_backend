-- GetHome Services v4: three quotation-only service categories (interior decor, security systems, solar).
-- Run AFTER 2026_12_gethome_services_v3.sql. Idempotent. Customers describe the job; providers send a quotation
-- after seeing the details and photos; the customer accepts one and pays through GetHome like any other service.
insert into svc_categories (id, name, description, sort) values
  ('interior_decor','Interior Decor','Interior design, finishing and styling by verified decorators',4),
  ('security_systems','Security Systems','CCTV cameras, alarms, electric fences and access control installed by verified technicians',5),
  ('solar','Solar & Inverter Installation','Solar panels, inverters and batteries installed by verified solar installers',6)
on conflict (id) do nothing;

insert into svc_subcategories (code, category_id, name, sort) values
  ('decor_full_home','interior_decor','Full home interior design',1),
  ('decor_living_room','interior_decor','Living room decor',2),
  ('decor_bedroom','interior_decor','Bedroom decor',3),
  ('decor_kitchen','interior_decor','Kitchen design and finishing',4),
  ('decor_ceiling_wall','interior_decor','Ceiling, wall and lighting design',5),
  ('decor_soft_furnishing','interior_decor','Curtains, blinds and soft furnishing',6),
  ('decor_furniture','interior_decor','Furniture sourcing and styling',7),
  ('decor_office','interior_decor','Office and commercial interiors',8),
  ('sec_cctv','security_systems','Security camera (CCTV) installation',1),
  ('sec_alarm','security_systems','Burglar alarm systems',2),
  ('sec_electric_fence','security_systems','Electric fence',3),
  ('sec_access_control','security_systems','Access control and intercom',4),
  ('sec_gate_automation','security_systems','Gate automation',5),
  ('sec_smart_lock','security_systems','Smart locks',6),
  ('sec_repair','security_systems','Security system repair and maintenance',7),
  ('solar_home','solar','Home solar and inverter installation',1),
  ('solar_commercial','solar','Commercial solar installation',2),
  ('solar_battery_upgrade','solar','Battery and inverter upgrade',3),
  ('solar_water_pump','solar','Solar water pump',4),
  ('solar_design','solar','Solar design and site assessment',5),
  ('solar_maintenance','solar','Solar maintenance and repair',6)
on conflict (code) do nothing;
