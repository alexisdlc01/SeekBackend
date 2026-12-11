import { Nation } from "../listings/enums/nation.enum";

export enum TenancyStatus {
	/** Created by hand by the landlord: waiting for every invited student to accept. */
	PENDING_ACCEPTANCE = "PENDING_ACCEPTANCE",
	ACTIVE = "ACTIVE",
	ENDED = "ENDED"
}

export enum DepositScheme {
	DPS = "DPS",
	TDS = "TDS",
	MYDEPOSITS = "MYDEPOSITS",
	/** The three schemes approved in Scotland. */
	SAFEDEPOSITS_SCOTLAND = "SAFEDEPOSITS_SCOTLAND",
	LPS_SCOTLAND = "LPS_SCOTLAND",
	MYDEPOSITS_SCOTLAND = "MYDEPOSITS_SCOTLAND",
	/** The three schemes approved in Northern Ireland. */
	TDS_NORTHERN_IRELAND = "TDS_NORTHERN_IRELAND",
	MYDEPOSITS_NORTHERN_IRELAND = "MYDEPOSITS_NORTHERN_IRELAND",
	LPS_NORTHERN_IRELAND = "LPS_NORTHERN_IRELAND"
}

export const SCOTTISH_SCHEMES = [DepositScheme.SAFEDEPOSITS_SCOTLAND, DepositScheme.LPS_SCOTLAND, DepositScheme.MYDEPOSITS_SCOTLAND];
export const NI_SCHEMES = [DepositScheme.TDS_NORTHERN_IRELAND, DepositScheme.MYDEPOSITS_NORTHERN_IRELAND, DepositScheme.LPS_NORTHERN_IRELAND];

/** The schemes a home in `nation` can protect its deposit with: Scotland and Northern Ireland have their own, England and Wales share the rest. */
export function schemesForNation(nation?: unknown): DepositScheme[] {
	if (nation === Nation.SCOTLAND) return SCOTTISH_SCHEMES;
	if (nation === Nation.NORTHERN_IRELAND) return NI_SCHEMES;
	return Object.values(DepositScheme).filter(scheme => !SCOTTISH_SCHEMES.includes(scheme) && !NI_SCHEMES.includes(scheme));
}

export enum TenancyDocumentType {
	TENANCY_AGREEMENT = "TENANCY_AGREEMENT",
	DEPOSIT_CERTIFICATE = "DEPOSIT_CERTIFICATE",
	GAS_SAFETY = "GAS_SAFETY",
	EPC = "EPC",
	EICR = "EICR",
	INVENTORY = "INVENTORY",
	COUNCIL_TAX_EXEMPTION = "COUNCIL_TAX_EXEMPTION",
	HOW_TO_RENT = "HOW_TO_RENT",
	OTHER = "OTHER"
}

/** Where a tenancy or contract file came from. */
export enum DocumentSource {
	EMAIL = "EMAIL",
	UPLOAD = "UPLOAD",
	SEEK = "SEEK"
}

export enum InventoryStage {
	CHECK_IN = "CHECK_IN",
	CHECK_OUT = "CHECK_OUT"
}
