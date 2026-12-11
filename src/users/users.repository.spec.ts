import { UsersRepository } from "./users.repository";

describe("UsersRepository.consumePasswordReset", () => {
	it("marks the address verified, so a squatted unverified signup is freed", async () => {
		const findOneAndUpdate = jest.fn().mockResolvedValue({ _id: "u1" });
		const repo = new UsersRepository({ findOneAndUpdate } as never);

		await expect(repo.consumePasswordReset("u1", "token-hash", "pw-hash")).resolves.toBe(true);

		const update = findOneAndUpdate.mock.calls[0][1];
		expect(update.$set).toEqual(
			expect.objectContaining({ password: "pw-hash", isVerified: true, refreshSessions: [], pushTokens: [] })
		);
	});

	it("clears the team only when asked (unproven account)", async () => {
		const findOneAndUpdate = jest.fn().mockResolvedValue({ _id: "u1" });
		const repo = new UsersRepository({ findOneAndUpdate } as never);

		await repo.consumePasswordReset("u1", "t", "p");
		await repo.consumePasswordReset("u1", "t", "p", true);

		expect(findOneAndUpdate.mock.calls[0][1].$set.team).toBeUndefined();
		expect(findOneAndUpdate.mock.calls[1][1].$set.team).toEqual([]);
	});
});

describe("UsersRepository.findTeamOwner", () => {
	it("never resolves a suspended owner, so their team cannot act for them", async () => {
		const findOne = jest.fn().mockReturnValue({ exec: jest.fn().mockResolvedValue(null) });
		const repo = new UsersRepository({ findOne } as never);

		await expect(repo.findTeamOwner("m1" as never)).resolves.toBeNull();
		expect(findOne).toHaveBeenCalledWith(expect.objectContaining({ suspendedAt: null, deletedAt: null }));
	});
});

describe("UsersRepository.consumeEmailChange", () => {
	it("kills any pending password-reset link", async () => {
		const findOneAndUpdate = jest.fn().mockResolvedValue({ _id: "u1" });
		const repo = new UsersRepository({ findOneAndUpdate } as never);

		await repo.consumeEmailChange("u1", "hash", "new@example.test");

		expect(findOneAndUpdate.mock.calls[0][1].$unset).toMatchObject({
			resetPasswordToken: 1,
			resetPasswordExpires: 1
		});
	});
});

describe("UsersRepository.replaceUnverified", () => {
	it("only overwrites a still-unverified account whose last send matches what the caller read", async () => {
		const findOneAndUpdate = jest.fn().mockResolvedValue(null);
		const repo = new UsersRepository({ findOneAndUpdate } as never);
		const sentAt = new Date();

		await expect(repo.replaceUnverified(
			{ _id: "u1", emailVerificationLastSentAt: sentAt } as never,
			{ email: "a@example.com", name: "A", role: "LANDLORD_AGENCY", emailVerificationToken: "h", profilePicUrl: undefined } as never
		)).resolves.toBeNull();

		const [filter, update] = findOneAndUpdate.mock.calls[0];
		expect(filter).toEqual({ _id: "u1", isVerified: false, emailVerificationLastSentAt: sentAt });
		expect(update.$set).toEqual(expect.objectContaining({ name: "A", role: "LANDLORD_AGENCY", team: [], refreshSessions: [], pushTokens: [] }));
		expect("profilePicUrl" in update.$set).toBe(false);
		expect(update.$unset).toEqual({ otpVerificationCode: 1, profilePicUrl: 1 });
	});
});
