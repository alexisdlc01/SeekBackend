import { plainToInstance } from "class-transformer";
import { PublicUserDto, UserDto } from "./user.dto";

describe("landlord contact details", () => {
	const landlord = {
		_id: "u1",
		name: "Priya",
		email: "priya@example.com",
		phone: "07700 900123",
		postalAddress: { line1: "2 Park Row", town: "Bristol", postcode: "BS1 5LJ" }
	};

	it("returns the postal address and phone to the account itself", () => {
		const own = plainToInstance(UserDto, landlord, { excludeExtraneousValues: true });
		expect(own.postalAddress).toEqual(expect.objectContaining({ line1: "2 Park Row", town: "Bristol", postcode: "BS1 5LJ" }));
		expect(own.phone).toBe("07700 900123");
	});

	it("never shows them to other users", () => {
		const shown = plainToInstance(PublicUserDto, landlord, { excludeExtraneousValues: true });
		expect(shown).not.toHaveProperty("postalAddress");
		expect(shown).not.toHaveProperty("phone");
	});
});
