namespace ChatApp.Services.Interfaces;

public interface IPasswordHasher
{
    string Hash(string password);
    bool Verify(string password, string passwordHash);

    /// <summary>
    /// Spends the same time as a real verification. Call it when the user does not exist so response
    /// timing does not reveal which emails are registered.
    /// </summary>
    void SimulateVerify(string password);
}
