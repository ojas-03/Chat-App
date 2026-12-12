using Orvyx.Models.Entities;

namespace Orvyx.Services.Interfaces;

public sealed record IssuedAccessToken(string Token, DateTime ExpiresAt);

public sealed record IssuedRefreshToken(string Token, string Hash, DateTime ExpiresAt);

public interface ITokenService
{
    IssuedAccessToken CreateAccessToken(User user);
    IssuedRefreshToken CreateRefreshToken();
    string HashRefreshToken(string token);
}
