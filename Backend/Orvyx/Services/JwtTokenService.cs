using System.Buffers.Text;
using System.Security.Cryptography;
using System.Text;
using Orvyx.Configuration;
using Orvyx.Models.Entities;
using Orvyx.Services.Interfaces;
using Microsoft.Extensions.Options;
using Microsoft.IdentityModel.JsonWebTokens;
using Microsoft.IdentityModel.Tokens;

namespace Orvyx.Services;

public sealed class JwtTokenService(IOptions<JwtOptions> options, TimeProvider timeProvider) : ITokenService
{
    private readonly JwtOptions _options = options.Value;
    private readonly SigningCredentials _signingCredentials =
        new(options.Value.CreateSigningKey(), SecurityAlgorithms.HmacSha256);
    private readonly JsonWebTokenHandler _handler = new();

    public IssuedAccessToken CreateAccessToken(User user)
    {
        var now = timeProvider.GetUtcNow().UtcDateTime;
        var expiresAt = now.Add(_options.AccessTokenLifetime);

        var token = _handler.CreateToken(new SecurityTokenDescriptor
        {
            Issuer = _options.Issuer,
            Audience = _options.Audience,
            IssuedAt = now,
            NotBefore = now,
            Expires = expiresAt,
            SigningCredentials = _signingCredentials,
            Claims = new Dictionary<string, object>
            {
                [JwtRegisteredClaimNames.Sub] = user.Id.ToString(),
                [JwtRegisteredClaimNames.Email] = user.Email,
                [JwtRegisteredClaimNames.Name] = user.FullName,
                [JwtRegisteredClaimNames.Jti] = Guid.NewGuid().ToString(),
            },
        });

        return new IssuedAccessToken(token, expiresAt);
    }

    public IssuedRefreshToken CreateRefreshToken(bool persistent)
    {
        var token = Base64Url.EncodeToString(RandomNumberGenerator.GetBytes(64));
        var lifetime = persistent ? _options.RefreshTokenLifetime : _options.SessionRefreshTokenLifetime;
        var expiresAt = timeProvider.GetUtcNow().UtcDateTime.Add(lifetime);
        return new IssuedRefreshToken(token, HashRefreshToken(token), expiresAt);
    }

    /// <summary>
    /// Refresh tokens are 512-bit random values, so a fast unsalted hash is sufficient; storing the
    /// hash means a database leak does not leak usable tokens.
    /// </summary>
    public string HashRefreshToken(string token) =>
        Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(token)));
}
