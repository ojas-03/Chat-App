using System.Text;
using Orvyx.Common;
using Orvyx.Models;
using Orvyx.Models.DTOs;
using Orvyx.Models.Entities;
using Orvyx.Repositories.Interfaces;
using Orvyx.Services.Interfaces;

namespace Orvyx.Services;

public sealed class AuthService(
    IUserRepository users,
    IRefreshTokenRepository refreshTokens,
    IUnitOfWork unitOfWork,
    ITokenService tokenService,
    IPasswordHasher passwordHasher,
    TimeProvider timeProvider,
    ILogger<AuthService> logger) : IAuthService
{
    private const string InvalidCredentials = "Invalid email or password.";
    private const string InvalidRefreshToken = "The session is invalid or has expired. Please sign in again.";
    private const string EmailTaken = "An account with this email already exists.";

    public async Task<AuthResult> RegisterAsync(RegisterRequest request, CancellationToken cancellationToken)
    {
        var email = EmailAddress.Normalize(request.Email);
        var fullName = request.FullName.Trim();

        if (fullName.Length == 0)
            throw new BadRequestException("Full name is required.");
        if (Encoding.UTF8.GetByteCount(request.Password) > ValidationLimits.PasswordMaxBytes)
            throw new BadRequestException($"Password must not exceed {ValidationLimits.PasswordMaxBytes} bytes.");
        if (await users.EmailExistsAsync(email, cancellationToken))
            throw new ConflictException(EmailTaken);

        var user = new User
        {
            Id = Guid.CreateVersion7(),
            Email = email,
            FullName = fullName,
            PasswordHash = passwordHasher.Hash(request.Password),
        };
        users.Add(user);
        var result = IssueTokens(user, familyId: Guid.CreateVersion7(), request.RememberMe);

        try
        {
            await unitOfWork.SaveChangesAsync(cancellationToken);
        }
        catch (DuplicateKeyException ex)
        {
            // Lost a race with a concurrent registration of the same email.
            throw new ConflictException(EmailTaken, ex);
        }

        logger.LogInformation("User {UserId} registered", user.Id);
        return result;
    }

    public async Task<AuthResult> LoginAsync(LoginRequest request, CancellationToken cancellationToken)
    {
        var user = await users.GetByEmailAsync(EmailAddress.Normalize(request.Email), cancellationToken);

        if (user is null)
        {
            passwordHasher.SimulateVerify(request.Password);
            throw new UnauthorizedException(InvalidCredentials);
        }

        if (!passwordHasher.Verify(request.Password, user.PasswordHash))
        {
            logger.LogInformation("Failed sign-in for user {UserId}", user.Id);
            throw new UnauthorizedException(InvalidCredentials);
        }

        var result = IssueTokens(user, familyId: Guid.CreateVersion7(), request.RememberMe);
        await unitOfWork.SaveChangesAsync(cancellationToken);
        return result;
    }

    public async Task<AuthResult> RefreshAsync(string? refreshToken, CancellationToken cancellationToken)
    {
        if (string.IsNullOrWhiteSpace(refreshToken))
            throw new UnauthorizedException(InvalidRefreshToken);

        var stored = await refreshTokens.GetByHashAsync(tokenService.HashRefreshToken(refreshToken), cancellationToken);
        var now = timeProvider.GetUtcNow().UtcDateTime;

        if (stored is null || stored.ExpiresAt <= now)
            throw new UnauthorizedException(InvalidRefreshToken);

        if (stored.RevokedAt is not null)
            await RevokeFamilyOnReuseAsync(stored, now, cancellationToken);

        var user = await users.GetForUpdateAsync(stored.UserId, cancellationToken)
                   ?? throw new UnauthorizedException(InvalidRefreshToken);

        // The rotated token keeps the "Keep me signed in" choice made at sign-in.
        var result = IssueTokens(user, stored.FamilyId, stored.Persistent, out var newTokenId);

        // Atomic compare-and-set: if a concurrent request already rotated this token, this one loses.
        if (!await refreshTokens.TryRevokeAsync(stored.Id, now, newTokenId, cancellationToken))
            await RevokeFamilyOnReuseAsync(stored, now, cancellationToken);

        await unitOfWork.SaveChangesAsync(cancellationToken);
        return result;
    }

    public async Task LogoutAsync(string? refreshToken, CancellationToken cancellationToken)
    {
        if (string.IsNullOrWhiteSpace(refreshToken))
            return;

        var stored = await refreshTokens.GetByHashAsync(tokenService.HashRefreshToken(refreshToken), cancellationToken);
        if (stored is not null)
            await refreshTokens.TryRevokeAsync(stored.Id, timeProvider.GetUtcNow().UtcDateTime, null, cancellationToken);
    }

    private async Task RevokeFamilyOnReuseAsync(RefreshToken stored, DateTime now, CancellationToken cancellationToken)
    {
        var revoked = await refreshTokens.RevokeFamilyAsync(stored.FamilyId, now, cancellationToken);
        logger.LogWarning(
            "Refresh token reuse detected for user {UserId}; revoked {Count} token(s) in family {FamilyId}",
            stored.UserId, revoked, stored.FamilyId);
        throw new UnauthorizedException(InvalidRefreshToken);
    }

    private AuthResult IssueTokens(User user, Guid familyId, bool persistent) =>
        IssueTokens(user, familyId, persistent, out _);

    private AuthResult IssueTokens(User user, Guid familyId, bool persistent, out Guid refreshTokenId)
    {
        var access = tokenService.CreateAccessToken(user);
        var refresh = tokenService.CreateRefreshToken(persistent);
        refreshTokenId = Guid.CreateVersion7();

        refreshTokens.Add(new RefreshToken
        {
            Id = refreshTokenId,
            UserId = user.Id,
            TokenHash = refresh.Hash,
            FamilyId = familyId,
            ExpiresAt = refresh.ExpiresAt,
            Persistent = persistent,
        });

        return new AuthResult(user.ToProfileResponse(), access.Token, access.ExpiresAt, refresh.Token, refresh.ExpiresAt,
            persistent);
    }
}
