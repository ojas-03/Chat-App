using Orvyx.Models.Entities;

namespace Orvyx.Services.Interfaces;

public sealed record IssuedAccessToken(string Token, DateTime ExpiresAt);

public sealed record IssuedRefreshToken(string Token, string Hash, DateTime ExpiresAt);

public interface ITokenService
{
    IssuedAccessToken CreateAccessToken(User user);
    /// <summary>A new refresh token; <paramref name="persistent"/> picks the long or the session lifetime.</summary>
    IssuedRefreshToken CreateRefreshToken(bool persistent);
    string HashRefreshToken(string token);
}
