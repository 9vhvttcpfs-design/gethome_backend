// Service businesses GetHome Services wants as providers (movers, cleaners, fumigators, decorators, security installers, solar installers).
// Prospect discovery can search for these instead of estate agents: pick the service when you create the job.
'use strict';
const SERVICES = {
  moving: { category: 'moving_company', label: 'moving companies, movers and relocation services', noun: 'moving companies',
    focus: ['moving and relocation companies', 'removal and haulage companies that move households and offices', 'logistics and trucking companies that do house and office moves'],
    osmTags: [['office', 'moving_company']], nameRe: 'mover|moving|relocat|removal|haulage' },
  cleaning: { category: 'cleaning_company', label: 'cleaning companies and cleaning services', noun: 'cleaning companies',
    focus: ['home and office cleaning companies', 'post-construction and commercial cleaning services', 'facility management and janitorial companies'],
    osmTags: [], nameRe: 'clean|janitor|facility' },
  fumigation: { category: 'fumigation_company', label: 'fumigation and pest control companies', noun: 'fumigation companies',
    focus: ['fumigation and pest control companies', 'termite and rodent control services', 'environmental health and sanitation companies'],
    osmTags: [], nameRe: 'fumigat|pest|termite' },
  interior_decor: { category: 'interior_decor_company', label: 'interior decorators and interior design companies', noun: 'interior design companies',
    focus: ['interior design and decoration companies', 'furniture, curtains and home finishing studios', 'interior fit-out and POP ceiling contractors'],
    osmTags: [['shop', 'interior_decoration']], nameRe: 'interior|decor|furnish|upholster|curtain' },
  security_systems: { category: 'security_company', label: 'CCTV, alarm and security system installers', noun: 'security installers',
    focus: ['CCTV and security camera installers', 'alarm, electric fence and access control installers', 'security technology and smart home companies'],
    osmTags: [['shop', 'security']], nameRe: 'cctv|security|surveillance|alarm|electric fence' },
  solar: { category: 'solar_company', label: 'solar and inverter installation companies', noun: 'solar installers',
    focus: ['solar panel and inverter installation companies', 'renewable energy and power backup companies', 'electrical contractors that install solar systems and batteries'],
    osmTags: [], nameRe: 'solar|inverter|renewable|power systems' },
  // Not a GetHome Services trade: shortlet hosts register as agents and list apartments, hence listsProperty.
  shortlet: { category: 'shortlet_host', listsProperty: true, label: 'shortlet and serviced apartment businesses', noun: 'shortlet apartments',
    focus: ['shortlet apartment hosts and companies', 'serviced apartment operators', 'short stay and holiday apartment managers'],
    osmTags: [['tourism', 'apartment']], nameRe: 'short.?let|short.?stay|serviced apartment' },
};
const SERVICE_KEYS = Object.keys(SERVICES);
const CATEGORY_LABELS = { moving_company: 'Moving company', cleaning_company: 'Cleaning company', fumigation_company: 'Fumigation company', interior_decor_company: 'Interior decor company', security_company: 'Security installer', solar_company: 'Solar installer', shortlet_host: 'Shortlet host' };
module.exports = { SERVICES, SERVICE_KEYS, CATEGORY_LABELS };
